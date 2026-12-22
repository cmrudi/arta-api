// A signed-in shop customer's own profile. For now it holds the WhatsApp number
// they verified on the profile page.
//
// Table CUSTOMER_PROFILE_TABLE_NAME (default CustomerProfile):
//   userId (S, partition key)  our own id for the customer (UUID)
//   auth0UserId (S)            Auth0 `sub` of the login that created the row, GSI auth0UserId-index
//   email (S, lowercase)       GSI email-index
//   firstName, lastName (S)    from the login (Google gives them) or typed on the profile page
//   whatsapp (S, E.164)        set only after the WhatsApp code is approved
//
// A login is matched by its userId: the https://api.artamobile.id/user_id claim
// the Auth0 post-login Action puts in the token (app_metadata.arta_user_id). A
// token without that claim (issued before the Action, or by an older session) is
// matched the old way: auth0UserId first, then the verified email, then the
// email-derived id. Email is optional: a customer may have none (WhatsApp login).
import { createHmac, randomInt, timingSafeEqual } from 'crypto';

import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

import { dynamoDocClient } from '../lib/dynamo';
import { emailUserId } from '../lib/emailUserId';
import { isTwilioWhatsappConfigured, sendWhatsappTemplate } from '../lib/twilioWhatsapp';

const TABLE = process.env.CUSTOMER_PROFILE_TABLE_NAME || 'CustomerProfile';
const AUTH0_INDEX = 'auth0UserId-index';
const EMAIL_INDEX = 'email-index';
// Verified WhatsApp number (E.164) -> profile. One number belongs to one profile: it is
// how a WhatsApp login finds the customer.
const WHATSAPP_INDEX = 'whatsapp-index';
// At most this many codes per customer per hour, and not more often than every 30 s.
const MAX_CODES_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;
const MIN_RESEND_MS = 30 * 1000;
// A code is valid for 10 minutes and for at most 5 wrong tries.
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;

// Our own one-time codes, sent with a Meta-approved WhatsApp *authentication*
// template through Twilio's Messages API (variable {{1}} = the code). Only an
// HMAC of the code is stored. Env: TWILIO_TEMPLATE_WHATSAPP_OTP (HX..., default
// language), optional TWILIO_TEMPLATE_WHATSAPP_OTP_EN, optional WHATSAPP_OTP_SECRET
// (HMAC key; falls back to TWILIO_AUTH_TOKEN).
const otpTemplate = (locale?: string): string => {
  const en = (process.env.TWILIO_TEMPLATE_WHATSAPP_OTP_EN || '').trim();

  return (locale === 'en' && en) || (process.env.TWILIO_TEMPLATE_WHATSAPP_OTP || '').trim();
};

const otpKey = (): string => (process.env.WHATSAPP_OTP_SECRET || process.env.TWILIO_AUTH_TOKEN || '').trim();

const isOtpConfigured = (): boolean => isTwilioWhatsappConfigured() && Boolean(otpTemplate()) && Boolean(otpKey());

/** HMAC of the code, bound to the profile and the number it was sent to. */
const hashCode = (userId: string, to: string, code: string): string =>
  createHmac('sha256', otpKey()).update(`${userId}|${to}|${code}`).digest('hex');

const sameHash = (a: string, b: string): boolean => {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');

  return x.length === y.length && timingSafeEqual(x, y);
};

export type CustomerProfile = {
  userId: string;
  auth0UserId: string;
  email?: string; // absent for a customer without an email (WhatsApp login)
  firstName?: string;
  lastName?: string;
  whatsapp?: string;
  whatsappVerifiedAt?: string;
  pendingWhatsapp?: string;
  otpHash?: string;
  otpExpiresAt?: string;
  otpAttempts?: number;
  otpSentAt?: string;
  codeWindowStart?: string;
  codeCount?: number;
  createdAt: string;
  updatedAt: string;
};

/** Who is calling, from the Auth0 token. Names are the token's given_name / family_name, if any. */
export type CustomerIdentity = {
  /** From the token's user_id claim; authoritative when present. */
  userId?: string;
  auth0UserId: string;
  /** Verified email from the token, if any. */
  email?: string;
  firstName?: string;
  lastName?: string;
};

export type PublicProfile = {
  userId: string | null;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  whatsapp: string | null;
  whatsappVerifiedAt: string | null;
};

const NAME_MAX = 50;

/** Trimmed, single-spaced name; '' when empty. Null when it is too long or has odd characters. */
export const normalizeName = (value: unknown): string | null => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;

  const name = value.trim().replace(/\s+/g, ' ');

  if (name.length > NAME_MAX) return null;
  // Letters in any script, combining marks, spaces, apostrophe, dot, hyphen.
  if (name && !/^[\p{L}\p{M}' .-]+$/u.test(name)) return null;

  return name;
};

export class ProfileError extends Error {
  constructor(public readonly status: number, public readonly reason: string, message: string) {
    super(message);
  }
}

const normalizeEmail = (value: string): string => value.trim().toLowerCase();

/** The caller's email, normalized; undefined when the login has none. */
const emailOf = (who: CustomerIdentity): string | undefined =>
  who.email && who.email.trim() ? normalizeEmail(who.email) : undefined;

/** The id a new profile for this caller gets: the token's userId, else the email-derived one. */
const newUserIdFor = (who: CustomerIdentity): string => {
  if (who.userId) return who.userId;
  const email = emailOf(who);

  if (!email) throw new ProfileError(403, 'NO_IDENTITY', 'login carries neither a user id nor an email');

  return emailUserId(email);
};

/**
 * A WhatsApp number in E.164. Indonesian local forms (08…, 8…, 628…) become +62…;
 * other countries must be typed with their + prefix. Null if it does not look valid.
 */
export const normalizeWhatsapp = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;

  const raw = value.trim();
  const digits = raw.replace(/\D/g, '');

  if (!digits) return null;

  let e164: string;

  if (raw.startsWith('+')) e164 = `+${digits}`;
  else if (digits.startsWith('62')) e164 = `+${digits}`;
  else if (digits.startsWith('0')) e164 = `+62${digits.slice(1)}`;
  else if (digits.startsWith('8')) e164 = `+62${digits}`;
  else return null;

  if (e164.startsWith('+62')) return /^\+628\d{7,11}$/.test(e164) ? e164 : null;

  return /^\+[1-9]\d{7,14}$/.test(e164) ? e164 : null;
};

// Saved names win; before anything is saved, the login's names are shown.
const toPublic = (email: string | undefined, item?: CustomerProfile, who?: CustomerIdentity): PublicProfile => ({
  userId: item?.userId || null,
  email: item?.email || email || null,
  // A saved name always has a first name. A row without one (made before a name was
  // saved, e.g. by the userId backfill) shows the login's name, as no row would.
  firstName: (item?.firstName ? item.firstName : who?.firstName) || null,
  lastName: (item?.firstName ? item.lastName : who?.lastName) || null,
  whatsapp: item?.whatsapp || null,
  whatsappVerifiedAt: item?.whatsappVerifiedAt || null,
});

const queryOne = async (index: string, key: string, value: string): Promise<CustomerProfile | undefined> => {
  const res = await dynamoDocClient.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: index,
      KeyConditionExpression: '#k = :v',
      ExpressionAttributeNames: { '#k': key },
      ExpressionAttributeValues: { ':v': value },
    }),
  );
  const items = (res.Items || []) as CustomerProfile[];

  // Should be one; if a race ever made two, use the oldest consistently.
  return items.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
};

/** The profile that has this verified WhatsApp number (E.164), if any. */
export const findByWhatsapp = async (e164: string): Promise<CustomerProfile | undefined> =>
  queryOne(WHATSAPP_INDEX, 'whatsapp', e164);

/**
 * The profile for this login. With a userId (token claim) only that row counts.
 * Without one: by Auth0 user id, else by (verified) email.
 */
const findProfile = async (who: CustomerIdentity): Promise<CustomerProfile | undefined> => {
  if (who.userId) return getByUserId(who.userId);

  const byAuth0 = await queryOne(AUTH0_INDEX, 'auth0UserId', who.auth0UserId);

  if (byAuth0) return byAuth0;

  const email = emailOf(who);

  if (!email) return undefined;

  const byEmail = await queryOne(EMAIL_INDEX, 'email', email);

  if (byEmail) return byEmail;

  // A row created a moment ago may not be in the email index yet; profiles made for
  // an email have a fixed id, so read that one directly (strongly consistent).
  return getByUserId(emailUserId(email));
};

/** Re-reads by primary key (strongly consistent) after a GSI lookup. */
const getByUserId = async (userId: string): Promise<CustomerProfile | undefined> => {
  const res = await dynamoDocClient.send(new GetCommand({ TableName: TABLE, Key: { userId }, ConsistentRead: true }));

  return res.Item as CustomerProfile | undefined;
};

/** The customer's Arta userId: the token's claim, else the profile found by Auth0 id / verified email. */
export const resolveUserId = async (who: CustomerIdentity): Promise<string | undefined> =>
  who.userId || (await findProfile(who))?.userId;

export const getProfile = async (who: CustomerIdentity): Promise<PublicProfile> =>
  toPublic(emailOf(who), await findProfile(who), who);

/** Names from the token, cleaned; dropped if they would not pass normalizeName. */
const tokenNames = (who: CustomerIdentity): { firstName?: string; lastName?: string } => {
  const firstName = normalizeName(who.firstName);
  const lastName = normalizeName(who.lastName);

  return { ...(firstName ? { firstName } : {}), ...(lastName ? { lastName } : {}) };
};

/** A new profile row for this login (names from the token when it has them). */
const newProfile = (who: CustomerIdentity, stamp: string, extra: Partial<CustomerProfile>): CustomerProfile => ({
  userId: newUserIdFor(who),
  auth0UserId: who.auth0UserId,
  ...(emailOf(who) ? { email: emailOf(who) } : {}),
  ...tokenNames(who),
  ...extra,
  createdAt: stamp,
  updatedAt: stamp,
});

/** Saves the customer's first and last name (creates the profile if needed). */
export const updateName = async (
  who: CustomerIdentity,
  rawFirst: unknown,
  rawLast: unknown,
): Promise<PublicProfile> => {
  const email = emailOf(who);
  const firstName = normalizeName(rawFirst);
  const lastName = normalizeName(rawLast);

  if (firstName === null || lastName === null) throw new ProfileError(400, 'INVALID_NAME', 'name is not valid');
  if (!firstName) throw new ProfileError(400, 'INVALID_NAME', 'first name is required');

  const stamp = new Date().toISOString();
  const found = await findProfile(who);

  if (!found) {
    const created = newProfile(who, stamp, {});

    created.firstName = firstName;
    if (lastName) created.lastName = lastName;
    else delete created.lastName;
    await dynamoDocClient.send(
      new PutCommand({ TableName: TABLE, Item: created, ConditionExpression: 'attribute_not_exists(userId)' }),
    );

    return toPublic(email, created);
  }

  await dynamoDocClient.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { userId: found.userId },
      UpdateExpression: lastName
        ? 'SET firstName = :f, lastName = :l, updatedAt = :t'
        : 'SET firstName = :f, updatedAt = :t REMOVE lastName',
      ExpressionAttributeValues: { ':f': firstName, ':t': stamp, ...(lastName ? { ':l': lastName } : {}) },
    }),
  );

  const next: CustomerProfile = { ...found, firstName, updatedAt: stamp };

  if (lastName) next.lastName = lastName;
  else delete next.lastName;

  return toPublic(email, next);
};

/** Sends a WhatsApp code to the number; it is saved only once the code is checked. */
export const startWhatsappChange = async (
  who: CustomerIdentity,
  rawNumber: unknown,
  locale?: string,
): Promise<{ to: string; expiresInSeconds: number }> => {
  const to = normalizeWhatsapp(rawNumber);

  if (!to) throw new ProfileError(400, 'INVALID_NUMBER', 'whatsapp number is not valid');
  if (!isOtpConfigured()) throw new ProfileError(503, 'NOT_CONFIGURED', 'WhatsApp verification is not configured');

  const found = await findProfile(who);
  const item = found ? await getByUserId(found.userId) : undefined;
  const now = new Date();

  if (item?.otpSentAt && now.getTime() - Date.parse(item.otpSentAt) < MIN_RESEND_MS) {
    throw new ProfileError(429, 'TOO_SOON', 'wait a moment before asking for another code');
  }

  const windowStart = item?.codeWindowStart ? Date.parse(item.codeWindowStart) : 0;
  const inWindow = Boolean(windowStart) && now.getTime() - windowStart < HOUR_MS;
  const count = inWindow ? item?.codeCount || 0 : 0;

  if (count >= MAX_CODES_PER_HOUR) throw new ProfileError(429, 'TOO_MANY_CODES', 'too many codes requested, try again later');

  const stamp = now.toISOString();
  const userId = item?.userId || newUserIdFor(who);
  const code = String(randomInt(0, 1000000)).padStart(6, '0');
  const sent = await sendWhatsappTemplate(to, otpTemplate(locale), { 1: code });

  if (!sent.ok) {
    // 21211 / 21614 / 63024 = not a valid (WhatsApp) number; 400s otherwise are our setup.
    if ([21211, 21614, 63024].includes(Number(sent.code))) {
      throw new ProfileError(400, 'INVALID_NUMBER', sent.message || 'number rejected');
    }
    console.error('WhatsApp code send failed', sent.httpStatus, sent.code, sent.message);
    throw new ProfileError(502, 'SEND_FAILED', `WhatsApp code could not be sent (${sent.httpStatus} ${sent.code || ''})`.trim());
  }

  const codeFields = {
    pendingWhatsapp: to,
    otpHash: hashCode(userId, to, code),
    otpExpiresAt: new Date(now.getTime() + CODE_TTL_MS).toISOString(),
    otpAttempts: 0,
    otpSentAt: stamp,
    codeWindowStart: inWindow && item?.codeWindowStart ? item.codeWindowStart : stamp,
    codeCount: count + 1,
  };

  if (item) {
    await dynamoDocClient.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { userId },
        UpdateExpression:
          'SET pendingWhatsapp = :p, otpHash = :h, otpExpiresAt = :e, otpAttempts = :a, otpSentAt = :s, ' +
          'codeWindowStart = :w, codeCount = :c, updatedAt = :u',
        ExpressionAttributeValues: {
          ':p': codeFields.pendingWhatsapp,
          ':h': codeFields.otpHash,
          ':e': codeFields.otpExpiresAt,
          ':a': 0,
          ':s': stamp,
          ':w': codeFields.codeWindowStart,
          ':c': codeFields.codeCount,
          ':u': stamp,
        },
      }),
    );
  } else {
    const created = newProfile(who, stamp, codeFields);

    created.userId = userId;
    await dynamoDocClient.send(
      new PutCommand({ TableName: TABLE, Item: created, ConditionExpression: 'attribute_not_exists(userId)' }),
    );
  }

  return { to, expiresInSeconds: CODE_TTL_MS / 1000 };
};

/** Checks the code for the pending number and, if it matches, saves the number. */
export const confirmWhatsappChange = async (who: CustomerIdentity, rawCode: unknown): Promise<PublicProfile> => {
  const email = emailOf(who);
  const code = typeof rawCode === 'string' ? rawCode.replace(/\s/g, '') : '';

  if (!/^\d{6}$/.test(code)) throw new ProfileError(400, 'INVALID_CODE', 'a 6-digit code is required');
  if (!otpKey()) throw new ProfileError(503, 'NOT_CONFIGURED', 'WhatsApp verification is not configured');

  const found = await findProfile(who);
  const item = found ? await getByUserId(found.userId) : undefined;
  const to = item?.pendingWhatsapp;

  if (!item || !to || !item.otpHash) throw new ProfileError(409, 'NO_PENDING', 'no code was requested for this account');

  const stamp = new Date().toISOString();
  const clearCode = 'REMOVE pendingWhatsapp, otpHash, otpExpiresAt, otpAttempts';

  if (!item.otpExpiresAt || Date.parse(item.otpExpiresAt) < Date.now() || (item.otpAttempts || 0) >= MAX_CODE_ATTEMPTS) {
    await dynamoDocClient.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { userId: item.userId },
        UpdateExpression: `SET updatedAt = :t ${clearCode}`,
        ExpressionAttributeValues: { ':t': stamp },
      }),
    );
    throw new ProfileError(410, 'CODE_EXPIRED', 'code expired, request a new one');
  }

  if (!sameHash(hashCode(item.userId, to, code), item.otpHash)) {
    // Count the miss; the hash condition stops a stale request from counting against a newer code.
    await dynamoDocClient.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { userId: item.userId },
        UpdateExpression: 'SET otpAttempts = if_not_exists(otpAttempts, :z) + :one, updatedAt = :t',
        ConditionExpression: 'otpHash = :h',
        ExpressionAttributeValues: { ':z': 0, ':one': 1, ':t': stamp, ':h': item.otpHash },
      }),
    ).catch(() => undefined);
    throw new ProfileError(400, 'WRONG_CODE', 'wrong code');
  }

  // One number, one profile: a WhatsApp login finds the customer by it.
  const holder = await findByWhatsapp(to);

  if (holder && holder.userId !== item.userId) {
    throw new ProfileError(409, 'NUMBER_TAKEN', 'this WhatsApp number is already used by another account');
  }

  // Saves only if this exact code is still the pending one (a code can be used once).
  await dynamoDocClient.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { userId: item.userId },
      UpdateExpression: `SET whatsapp = :w, whatsappVerifiedAt = :t, updatedAt = :t ${clearCode}`,
      ConditionExpression: 'otpHash = :h',
      ExpressionAttributeValues: { ':w': to, ':t': stamp, ':h': item.otpHash },
    }),
  ).catch((e: unknown) => {
    if ((e as { name?: string })?.name === 'ConditionalCheckFailedException') {
      throw new ProfileError(410, 'CODE_EXPIRED', 'code expired, request a new one');
    }
    throw e;
  });

  return toPublic(email, { ...item, whatsapp: to, whatsappVerifiedAt: stamp, updatedAt: stamp });
};

/** Removes the WhatsApp number; the profile row (userId, auth0UserId, email) stays. */
export const removeWhatsapp = async (who: CustomerIdentity): Promise<PublicProfile> => {
  const email = emailOf(who);
  const item = await findProfile(who);

  if (!item) return toPublic(email);

  const stamp = new Date().toISOString();

  await dynamoDocClient.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { userId: item.userId },
      UpdateExpression: 'SET updatedAt = :t REMOVE whatsapp, whatsappVerifiedAt, pendingWhatsapp, otpHash, otpExpiresAt, otpAttempts',
      ExpressionAttributeValues: { ':t': stamp },
    }),
  );

  const rest: CustomerProfile = { ...item, updatedAt: stamp };

  delete rest.whatsapp;
  delete rest.whatsappVerifiedAt;

  return toPublic(email, rest);
};

/**
 * POST /v2/profile/create, called by the Auth0 post-login Action on a user's first
 * login (no app_metadata.arta_user_id yet). Returns the userId the Action must save
 * and put in the tokens:
 *   1. the row with the Action's candidate id (the email-derived id), if it exists;
 *   2. else the profile already holding this email (e.g. an older profile with a
 *      random id), so one customer never gets two profiles;
 *   3. else a new row with the candidate id (email only when verified).
 * A concurrent creator ends on the same row (conditional put, then read by id).
 */
export type ActionLogin = {
  candidateUserId: string;
  auth0UserId: string;
  email?: string; // verified only
  phone?: string; // verified only (WhatsApp login), E.164
  firstName?: string;
  lastName?: string;
};

export const createProfileForLogin = async (login: ActionLogin): Promise<{ userId: string; created: boolean }> => {
  const byId = await getByUserId(login.candidateUserId);

  if (byId) return { userId: byId.userId, created: false };

  const email = login.email && login.email.trim() ? normalizeEmail(login.email) : undefined;

  if (email) {
    const byEmail = await queryOne(EMAIL_INDEX, 'email', email);

    if (byEmail) return { userId: byEmail.userId, created: false };
  }

  // A WhatsApp login: the profile that verified this number (e.g. an email customer who
  // added it on their profile page) is the same customer.
  const phone = login.phone ? normalizeWhatsapp(login.phone) || undefined : undefined;

  if (phone) {
    const byPhone = await findByWhatsapp(phone);

    if (byPhone) return { userId: byPhone.userId, created: false };
  }

  const who: CustomerIdentity = {
    userId: login.candidateUserId,
    auth0UserId: login.auth0UserId,
    email,
    firstName: login.firstName,
    lastName: login.lastName,
  };
  const stamp = new Date().toISOString();
  // A phone login proved the number by its code, so it is saved as verified.
  const created = newProfile(who, stamp, phone ? { whatsapp: phone, whatsappVerifiedAt: stamp } : {});

  try {
    await dynamoDocClient.send(
      new PutCommand({ TableName: TABLE, Item: created, ConditionExpression: 'attribute_not_exists(userId)' }),
    );
  } catch (e) {
    if ((e as { name?: string })?.name !== 'ConditionalCheckFailedException') throw e;

    return { userId: created.userId, created: false }; // made by someone else just now
  }

  return { userId: created.userId, created: true };
};

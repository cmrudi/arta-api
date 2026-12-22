// A signed-in shop customer's own profile. For now it holds the WhatsApp number
// they verified on the profile page.
//
// Table CUSTOMER_PROFILE_TABLE_NAME (default CustomerProfile):
//   userId (S, partition key)  our own id for the customer (UUID)
//   auth0UserId (S)            Auth0 `sub` of the login that created the row, GSI auth0UserId-index
//   email (S, lowercase)       GSI email-index
//   whatsapp (S, E.164)        set only after the WhatsApp code is approved
//
// A login is matched by auth0UserId first, then by email: the API only accepts
// verified emails, so a customer who signs in with Google one day and with email
// + password the next (two Auth0 user ids, same email) still gets one profile.
import { randomUUID } from 'crypto';

import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

import { dynamoDocClient } from '../lib/dynamo';
import { checkWhatsAppCode, isTwilioVerifyConfigured, sendWhatsAppCode } from '../lib/twilioVerify';

const TABLE = process.env.CUSTOMER_PROFILE_TABLE_NAME || 'CustomerProfile';
const AUTH0_INDEX = 'auth0UserId-index';
const EMAIL_INDEX = 'email-index';
// At most this many codes per customer per hour (Twilio also limits per number).
const MAX_CODES_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

export type CustomerProfile = {
  userId: string;
  auth0UserId: string;
  email: string;
  whatsapp?: string;
  whatsappVerifiedAt?: string;
  pendingWhatsapp?: string;
  codeWindowStart?: string;
  codeCount?: number;
  createdAt: string;
  updatedAt: string;
};

export type CustomerIdentity = { auth0UserId: string; email: string };

export type PublicProfile = {
  userId: string | null;
  email: string;
  whatsapp: string | null;
  whatsappVerifiedAt: string | null;
};

export class ProfileError extends Error {
  constructor(public readonly status: number, public readonly reason: string, message: string) {
    super(message);
  }
}

const normalizeEmail = (value: string): string => value.trim().toLowerCase();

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

const toPublic = (email: string, item?: CustomerProfile): PublicProfile => ({
  userId: item?.userId || null,
  email: item?.email || email,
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

/** The profile for this login: by Auth0 user id, else by (verified) email. */
const findProfile = async (who: CustomerIdentity): Promise<CustomerProfile | undefined> => {
  const byAuth0 = await queryOne(AUTH0_INDEX, 'auth0UserId', who.auth0UserId);

  if (byAuth0) return byAuth0;

  return queryOne(EMAIL_INDEX, 'email', normalizeEmail(who.email));
};

/** Re-reads by primary key (strongly consistent) after a GSI lookup. */
const getByUserId = async (userId: string): Promise<CustomerProfile | undefined> => {
  const res = await dynamoDocClient.send(new GetCommand({ TableName: TABLE, Key: { userId }, ConsistentRead: true }));

  return res.Item as CustomerProfile | undefined;
};

export const getProfile = async (who: CustomerIdentity): Promise<PublicProfile> =>
  toPublic(normalizeEmail(who.email), await findProfile(who));

/** Sends a WhatsApp code to the number; it is saved only once the code is checked. */
export const startWhatsappChange = async (
  who: CustomerIdentity,
  rawNumber: unknown,
  locale?: string,
): Promise<{ to: string }> => {
  const email = normalizeEmail(who.email);
  const to = normalizeWhatsapp(rawNumber);

  if (!to) throw new ProfileError(400, 'INVALID_NUMBER', 'whatsapp number is not valid');
  if (!isTwilioVerifyConfigured()) throw new ProfileError(503, 'NOT_CONFIGURED', 'WhatsApp verification is not configured');

  const found = await findProfile(who);
  const item = found ? await getByUserId(found.userId) : undefined;
  const now = new Date();
  const windowStart = item?.codeWindowStart ? Date.parse(item.codeWindowStart) : 0;
  const inWindow = Boolean(windowStart) && now.getTime() - windowStart < HOUR_MS;
  const count = inWindow ? item?.codeCount || 0 : 0;

  if (count >= MAX_CODES_PER_HOUR) throw new ProfileError(429, 'TOO_MANY_CODES', 'too many codes requested, try again later');

  const sent = await sendWhatsAppCode(to, locale);

  if (!sent.ok) {
    // 60203 = Twilio's own send limit for this number; 400 = number rejected.
    if (sent.code === 60203) throw new ProfileError(429, 'TOO_MANY_CODES', 'too many codes sent to this number');
    if (sent.httpStatus === 400) throw new ProfileError(400, 'INVALID_NUMBER', sent.message || 'number rejected');
    throw new ProfileError(502, 'SEND_FAILED', `WhatsApp code could not be sent (${sent.httpStatus} ${sent.code || ''})`.trim());
  }

  const stamp = now.toISOString();
  const codeFields = {
    pendingWhatsapp: to,
    codeWindowStart: inWindow && item?.codeWindowStart ? item.codeWindowStart : stamp,
    codeCount: count + 1,
  };

  if (item) {
    await dynamoDocClient.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { userId: item.userId },
        UpdateExpression: 'SET pendingWhatsapp = :p, codeWindowStart = :w, codeCount = :c, updatedAt = :u',
        ExpressionAttributeValues: {
          ':p': codeFields.pendingWhatsapp,
          ':w': codeFields.codeWindowStart,
          ':c': codeFields.codeCount,
          ':u': stamp,
        },
      }),
    );
  } else {
    const created: CustomerProfile = {
      userId: randomUUID(),
      auth0UserId: who.auth0UserId,
      email,
      ...codeFields,
      createdAt: stamp,
      updatedAt: stamp,
    };

    await dynamoDocClient.send(
      new PutCommand({ TableName: TABLE, Item: created, ConditionExpression: 'attribute_not_exists(userId)' }),
    );
  }

  return { to };
};

/** Checks the code for the pending number and, if it matches, saves the number. */
export const confirmWhatsappChange = async (who: CustomerIdentity, rawCode: unknown): Promise<PublicProfile> => {
  const email = normalizeEmail(who.email);
  const code = typeof rawCode === 'string' ? rawCode.replace(/\s/g, '') : '';

  if (!/^\d{4,10}$/.test(code)) throw new ProfileError(400, 'INVALID_CODE', 'code is required');
  if (!isTwilioVerifyConfigured()) throw new ProfileError(503, 'NOT_CONFIGURED', 'WhatsApp verification is not configured');

  const found = await findProfile(who);
  const item = found ? await getByUserId(found.userId) : undefined;
  const to = item?.pendingWhatsapp;

  if (!item || !to) throw new ProfileError(409, 'NO_PENDING', 'no code was requested for this account');

  const check = await checkWhatsAppCode(to, code);

  // 404 = verification expired, used up its attempts or already approved.
  if (check.httpStatus === 404) throw new ProfileError(410, 'CODE_EXPIRED', 'code expired, request a new one');
  if (!check.ok) throw new ProfileError(502, 'CHECK_FAILED', `code could not be checked (${check.httpStatus})`);
  if (check.status !== 'approved') throw new ProfileError(400, 'WRONG_CODE', 'wrong code');

  const stamp = new Date().toISOString();

  await dynamoDocClient.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { userId: item.userId },
      UpdateExpression: 'SET whatsapp = :w, whatsappVerifiedAt = :t, updatedAt = :t REMOVE pendingWhatsapp',
      ExpressionAttributeValues: { ':w': to, ':t': stamp },
    }),
  );

  return toPublic(email, { ...item, whatsapp: to, whatsappVerifiedAt: stamp, updatedAt: stamp });
};

/** Removes the WhatsApp number; the profile row (userId, auth0UserId, email) stays. */
export const removeWhatsapp = async (who: CustomerIdentity): Promise<PublicProfile> => {
  const email = normalizeEmail(who.email);
  const item = await findProfile(who);

  if (!item) return toPublic(email);

  const stamp = new Date().toISOString();

  await dynamoDocClient.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { userId: item.userId },
      UpdateExpression: 'SET updatedAt = :t REMOVE whatsapp, whatsappVerifiedAt, pendingWhatsapp',
      ExpressionAttributeValues: { ':t': stamp },
    }),
  );

  const rest: CustomerProfile = { ...item, updatedAt: stamp };

  delete rest.whatsapp;
  delete rest.whatsappVerifiedAt;

  return toPublic(email, rest);
};

// A signed-in customer's own profile data, keyed by their Auth0 email. For now it
// holds the WhatsApp number they verified on the shop's profile page.
// Table CUSTOMER_PROFILE_TABLE_NAME (default CustomerProfile), key email (S).
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

import { dynamoDocClient } from '../lib/dynamo';
import { checkWhatsAppCode, isTwilioVerifyConfigured, sendWhatsAppCode } from '../lib/twilioVerify';

const TABLE = process.env.CUSTOMER_PROFILE_TABLE_NAME || 'CustomerProfile';
// At most this many codes per account per hour (Twilio also limits per number).
const MAX_CODES_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

export type CustomerProfile = {
  email: string;
  whatsapp?: string;
  whatsappVerifiedAt?: string;
  pendingWhatsapp?: string;
  codeWindowStart?: string;
  codeCount?: number;
  createdAt?: string;
  updatedAt?: string;
};

export type PublicProfile = { email: string; whatsapp: string | null; whatsappVerifiedAt: string | null };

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
  email,
  whatsapp: item?.whatsapp || null,
  whatsappVerifiedAt: item?.whatsappVerifiedAt || null,
});

const getItem = async (email: string): Promise<CustomerProfile | undefined> => {
  const res = await dynamoDocClient.send(new GetCommand({ TableName: TABLE, Key: { email } }));

  return res.Item as CustomerProfile | undefined;
};

export const getProfile = async (rawEmail: string): Promise<PublicProfile> => {
  const email = normalizeEmail(rawEmail);

  return toPublic(email, await getItem(email));
};

/** Sends a WhatsApp code to the number; it is saved only once the code is checked. */
export const startWhatsappChange = async (
  rawEmail: string,
  rawNumber: unknown,
  locale?: string,
): Promise<{ to: string }> => {
  const email = normalizeEmail(rawEmail);
  const to = normalizeWhatsapp(rawNumber);

  if (!to) throw new ProfileError(400, 'INVALID_NUMBER', 'whatsapp number is not valid');
  if (!isTwilioVerifyConfigured()) throw new ProfileError(503, 'NOT_CONFIGURED', 'WhatsApp verification is not configured');

  const item = await getItem(email);
  const now = new Date();
  const windowStart = item?.codeWindowStart ? Date.parse(item.codeWindowStart) : 0;
  const inWindow = windowStart && now.getTime() - windowStart < HOUR_MS;
  const count = inWindow ? item?.codeCount || 0 : 0;

  if (count >= MAX_CODES_PER_HOUR) throw new ProfileError(429, 'TOO_MANY_CODES', 'too many codes requested, try again later');

  const sent = await sendWhatsAppCode(to, locale);

  if (!sent.ok) {
    // 60200 invalid parameter / 60205 not a mobile or not on WhatsApp; 60203 Twilio's own send limit.
    if (sent.code === 60203) throw new ProfileError(429, 'TOO_MANY_CODES', 'too many codes sent to this number');
    if (sent.httpStatus === 400) throw new ProfileError(400, 'INVALID_NUMBER', sent.message || 'number rejected');
    throw new ProfileError(502, 'SEND_FAILED', `WhatsApp code could not be sent (${sent.httpStatus} ${sent.code || ''})`.trim());
  }

  await dynamoDocClient.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { email },
      UpdateExpression:
        'SET pendingWhatsapp = :p, codeWindowStart = :w, codeCount = :c, updatedAt = :u, createdAt = if_not_exists(createdAt, :u)',
      ExpressionAttributeValues: {
        ':p': to,
        ':w': inWindow && item?.codeWindowStart ? item.codeWindowStart : now.toISOString(),
        ':c': count + 1,
        ':u': now.toISOString(),
      },
    }),
  );

  return { to };
};

/** Checks the code for the pending number and, if it matches, saves the number. */
export const confirmWhatsappChange = async (rawEmail: string, rawCode: unknown): Promise<PublicProfile> => {
  const email = normalizeEmail(rawEmail);
  const code = typeof rawCode === 'string' ? rawCode.replace(/\s/g, '') : '';

  if (!/^\d{4,10}$/.test(code)) throw new ProfileError(400, 'INVALID_CODE', 'code is required');
  if (!isTwilioVerifyConfigured()) throw new ProfileError(503, 'NOT_CONFIGURED', 'WhatsApp verification is not configured');

  const item = await getItem(email);
  const to = item?.pendingWhatsapp;

  if (!to) throw new ProfileError(409, 'NO_PENDING', 'no code was requested for this account');

  const check = await checkWhatsAppCode(to, code);

  // 404 = verification expired, used up its attempts or already approved.
  if (check.httpStatus === 404) throw new ProfileError(410, 'CODE_EXPIRED', 'code expired, request a new one');
  if (!check.ok) throw new ProfileError(502, 'CHECK_FAILED', `code could not be checked (${check.httpStatus})`);
  if (check.status !== 'approved') throw new ProfileError(400, 'WRONG_CODE', 'wrong code');

  const now = new Date().toISOString();
  const next: CustomerProfile = {
    ...(item as CustomerProfile),
    email,
    whatsapp: to,
    whatsappVerifiedAt: now,
    updatedAt: now,
  };

  delete next.pendingWhatsapp;
  await dynamoDocClient.send(new PutCommand({ TableName: TABLE, Item: next }));

  return toPublic(email, next);
};

export const removeWhatsapp = async (rawEmail: string): Promise<PublicProfile> => {
  const email = normalizeEmail(rawEmail);
  const item = await getItem(email);

  if (!item) return toPublic(email);

  const rest: CustomerProfile = { ...item, updatedAt: new Date().toISOString() };

  delete rest.whatsapp;
  delete rest.whatsappVerifiedAt;
  delete rest.pendingWhatsapp;

  // Keep the row (it holds the code rate limit) unless nothing else is left in it.
  if (!rest.codeWindowStart) {
    await dynamoDocClient.send(new DeleteCommand({ TableName: TABLE, Key: { email } }));
  } else {
    await dynamoDocClient.send(new PutCommand({ TableName: TABLE, Item: rest }));
  }

  return toPublic(email);
};

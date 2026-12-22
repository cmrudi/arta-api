import { createHash } from 'crypto';

// The userId a customer profile gets when it is created for an email.
//
// It is a UUIDv5 of "email:<lowercased email>" in a fixed namespace, so every
// creator (arta-api, the Auth0 post-login Action, the SIMCards userId backfill
// and stamper) arrives at the same id for the same email, and a
// create-if-not-exists write can never produce two profiles for one email.
// Must stay identical to userid-backfill (Python uuid.uuid5(NAMESPACE, "email:" + email))
// and auth0-actions/post-login-arta-user-id.js.
export const PROFILE_ID_NAMESPACE = 'b3a12cb6-0186-45a1-8d02-1322cfb2e2ec';

const uuidv5 = (namespace: string, name: string): string => {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(Buffer.from(name, 'utf8')).digest();
  const b = hash.subarray(0, 16);

  b[6] = (b[6] & 0x0f) | 0x50; // version 5
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = b.toString('hex');

  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/** userId for a new profile of this (already normalized: trimmed, lowercase) email. */
export const emailUserId = (normalizedEmail: string): string => uuidv5(PROFILE_ID_NAMESPACE, `email:${normalizedEmail}`);

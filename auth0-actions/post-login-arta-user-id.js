/**
 * Auth0 post-login Action "Arta user id" (tenant artamobile.us.auth0.com).
 *
 * Gives every login its Arta userId, with no network call:
 *   - First time per Auth0 user (no app_metadata.arta_user_id yet, email verified):
 *     userId = UUIDv5("email:" + lowercased email) in the Arta namespace, the same
 *     id arta-api (src/lib/emailUserId.ts) and the SIMCards userId backfill give the
 *     CustomerProfile of that email. Saved in app_metadata.arta_user_id, so it stays
 *     the same if the login's email changes later.
 *   - Every login: adds the claim https://api.artamobile.id/user_id to the ID and
 *     access tokens.
 * The CustomerProfile row itself is created by arta-api / the SIMCards stamper
 * when first needed, always with this same id.
 */
const crypto = require('crypto');

const NAMESPACE = 'b3a12cb6-0186-45a1-8d02-1322cfb2e2ec'; // must match arta-api emailUserId.ts
const USER_ID_CLAIM = 'https://api.artamobile.id/user_id';

const uuidv5 = (namespace, name) => {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const b = crypto.createHash('sha1').update(ns).update(Buffer.from(name, 'utf8')).digest().subarray(0, 16);

  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');

  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

exports.onExecutePostLogin = async (event, api) => {
  let userId = event.user.app_metadata && event.user.app_metadata.arta_user_id;

  if (!userId) {
    const email = typeof event.user.email === 'string' ? event.user.email.trim().toLowerCase() : '';

    if (!email || event.user.email_verified !== true) return;
    userId = uuidv5(NAMESPACE, `email:${email}`);
    api.user.setAppMetadata('arta_user_id', userId);
  }

  api.idToken.setCustomClaim(USER_ID_CLAIM, userId);
  api.accessToken.setCustomClaim(USER_ID_CLAIM, userId);
};

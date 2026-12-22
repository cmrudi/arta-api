/**
 * Auth0 post-login Action "Arta user id" (tenant artamobile.us.auth0.com).
 *
 * Gives every login its Arta CustomerProfile, by userId:
 *   - Later logins (app_metadata.arta_user_id set): no network call, just the claim.
 *   - First login per Auth0 user: calls arta-api POST /v2/profile/create with a
 *     candidate id: UUIDv5 of the verified email (same as arta-api emailUserId.ts and
 *     the SIMCards backfill), or for a WhatsApp (passwordless phone) login, of the
 *     verified phone number. arta-api returns the profile's real id: an existing
 *     profile for that email, or the profile that verified that WhatsApp number, wins;
 *     else it creates one with the candidate. The returned id is saved in
 *     app_metadata.arta_user_id.
 *   - Adds the claim https://api.artamobile.id/user_id to the ID and access tokens.
 * Any failure (timeout, error) never blocks the login: no claim this time, nothing
 * saved, and it is tried again at the next login. arta-api then finds the
 * customer by email, as before.
 *
 * Secret: ARTA_ACTION_SECRET (= arta-api env AUTH0_ACTION_SECRET).
 */
const crypto = require('crypto');

const API_URL = 'https://api.artamobile.id/v2/profile/create';
const NAMESPACE = 'b3a12cb6-0186-45a1-8d02-1322cfb2e2ec'; // must match arta-api emailUserId.ts
const USER_ID_CLAIM = 'https://api.artamobile.id/user_id';
const TIMEOUT_MS = 3000;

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
    const email = typeof event.user.email === 'string' && event.user.email_verified === true
      ? event.user.email.trim().toLowerCase()
      : '';
    const phone = typeof event.user.phone_number === 'string' && event.user.phone_verified === true
      ? event.user.phone_number.trim()
      : '';

    if (!email && !phone) return;
    if (!event.secrets.ARTA_ACTION_SECRET) {
      console.log('ARTA_ACTION_SECRET is not set');
      return;
    }

    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-arta-action-secret': event.secrets.ARTA_ACTION_SECRET },
        body: JSON.stringify({
          userId: uuidv5(NAMESPACE, email ? `email:${email}` : `phone:${phone}`),
          auth0UserId: event.user.user_id,
          ...(email ? { email, emailVerified: true } : {}),
          ...(phone ? { phone, phoneVerified: true } : {}),
          firstName: event.user.given_name,
          lastName: event.user.family_name,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      if (!res.ok) {
        console.log('arta profile create failed', res.status);
        return;
      }
      const data = await res.json();

      if (!data || typeof data.userId !== 'string') return;
      userId = data.userId;
      api.user.setAppMetadata('arta_user_id', userId);
    } catch (e) {
      console.log('arta profile create error', e && e.message);
      return;
    }
  }

  api.idToken.setCustomClaim(USER_ID_CLAIM, userId);
  api.accessToken.setCustomClaim(USER_ID_CLAIM, userId);
};

/**
 * Auth0 custom phone provider Action "WhatsApp login code" (trigger
 * custom-phone-provider, tenant artamobile.us.auth0.com; Branding > Phone Provider =
 * Custom). Auth0 calls it to deliver a phone message, e.g. the code of a passwordless
 * phone login. We hand the code to arta-api POST /v2/auth/whatsapp-code, which sends
 * it with the Meta-approved WhatsApp authentication template through Twilio (Twilio
 * credentials stay in arta-api).
 *
 * Throwing tells Auth0 the message was not delivered.
 * Secret: ARTA_ACTION_SECRET (= arta-api env AUTH0_ACTION_SECRET).
 */
const API_URL = 'https://api.artamobile.id/v2/auth/whatsapp-code';
const TIMEOUT_MS = 8000;

exports.onExecuteCustomPhoneProvider = async (event, api) => {
  const n = event.notification || {};

  if (!n.code || !n.recipient) throw new Error(`unsupported phone message (${n.message_type || 'unknown'})`);

  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-arta-action-secret': event.secrets.ARTA_ACTION_SECRET },
    body: JSON.stringify({ to: n.recipient, code: String(n.code), locale: n.locale }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!res.ok) throw new Error(`WhatsApp code not sent (${res.status})`);
};

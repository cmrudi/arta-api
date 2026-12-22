// WhatsApp template messages through Twilio's Messages API (Content API templates).
// A business-initiated WhatsApp message must use a template Meta has approved, so
// the text lives in Twilio (ContentSid HX...) and only the variables are sent.
// Env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN (or TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET),
//      TWILIO_WHATSAPP_FROM (+62..., the WhatsApp sender) or TWILIO_MESSAGING_SERVICE_SID.
const TIMEOUT_MS = 10000;

const env = (key: string): string => (process.env[key] || '').trim();

export const isTwilioWhatsappConfigured = (): boolean =>
  Boolean(
    env('TWILIO_ACCOUNT_SID') &&
      (env('TWILIO_AUTH_TOKEN') || (env('TWILIO_API_KEY_SID') && env('TWILIO_API_KEY_SECRET'))) &&
      (env('TWILIO_WHATSAPP_FROM') || env('TWILIO_MESSAGING_SERVICE_SID')),
  );

export type TwilioSendResult = {
  ok: boolean;
  httpStatus: number;
  sid?: string;
  status?: string;
  code?: number;
  message?: string;
};

/** Sends one approved template to `to` (E.164) on WhatsApp. Never throws on HTTP errors. */
export const sendWhatsappTemplate = async (
  to: string,
  contentSid: string,
  variables: Record<string, string>,
): Promise<TwilioSendResult> => {
  const accountSid = env('TWILIO_ACCOUNT_SID');
  const user = env('TWILIO_API_KEY_SID') || accountSid;
  const pass = env('TWILIO_API_KEY_SID') ? env('TWILIO_API_KEY_SECRET') : env('TWILIO_AUTH_TOKEN');
  const form = new URLSearchParams();

  form.set('To', `whatsapp:${to}`);
  if (env('TWILIO_MESSAGING_SERVICE_SID')) form.set('MessagingServiceSid', env('TWILIO_MESSAGING_SERVICE_SID'));
  else form.set('From', `whatsapp:${env('TWILIO_WHATSAPP_FROM').replace(/^whatsapp:/, '')}`);
  form.set('ContentSid', contentSid);
  form.set('ContentVariables', JSON.stringify(variables));

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as { sid?: string; status?: string; code?: number; message?: string };

  return { ok: res.ok, httpStatus: res.status, sid: body.sid, status: body.status, code: body.code, message: body.message };
};

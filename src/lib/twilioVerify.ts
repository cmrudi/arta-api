// Twilio Verify over WhatsApp: sends a one-time code to a number and checks it.
// Verify carries its own Meta-approved authentication template, so no template
// of ours has to be approved. Env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN (or
// TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET), TWILIO_VERIFY_SERVICE_SID (VA...).
const TIMEOUT_MS = 10000;

const env = (key: string): string => (process.env[key] || '').trim();

export const isTwilioVerifyConfigured = (): boolean =>
  Boolean(
    env('TWILIO_ACCOUNT_SID') &&
      env('TWILIO_VERIFY_SERVICE_SID') &&
      (env('TWILIO_AUTH_TOKEN') || (env('TWILIO_API_KEY_SID') && env('TWILIO_API_KEY_SECRET'))),
  );

const authHeader = (): string => {
  const user = env('TWILIO_API_KEY_SID') || env('TWILIO_ACCOUNT_SID');
  const pass = env('TWILIO_API_KEY_SID') ? env('TWILIO_API_KEY_SECRET') : env('TWILIO_AUTH_TOKEN');

  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
};

type TwilioResult = { ok: boolean; httpStatus: number; status?: string; code?: number; message?: string };

const post = async (path: string, form: Record<string, string>): Promise<TwilioResult> => {
  const res = await fetch(`https://verify.twilio.com/v2/Services/${env('TWILIO_VERIFY_SERVICE_SID')}/${path}`, {
    method: 'POST',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as { status?: string; code?: number; message?: string };

  return { ok: res.ok, httpStatus: res.status, status: body.status, code: body.code, message: body.message };
};

/** Starts a verification: Twilio sends the code to `to` (E.164) on WhatsApp. */
export const sendWhatsAppCode = async (to: string, locale?: string): Promise<TwilioResult> => {
  const form: Record<string, string> = { To: to, Channel: 'whatsapp' };

  if (locale) form.Locale = locale;

  return post('Verifications', form);
};

/** Checks a code. status "approved" means it matched; "pending" means wrong code. */
export const checkWhatsAppCode = async (to: string, code: string): Promise<TwilioResult> =>
  post('VerificationCheck', { To: to, Code: code });

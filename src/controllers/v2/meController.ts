import { Request, Response } from 'express';

import { AuthenticatedLocals, getAuth0Email } from '../../middlewares/auth0BearerAuth';
import {
  confirmWhatsappChange,
  getProfile,
  CustomerIdentity,
  ProfileError,
  removeWhatsapp,
  startWhatsappChange,
} from '../../services/customerProfileService';

type Res = Response<unknown, AuthenticatedLocals>;

// The customer is identified only by the token: its Auth0 user id (sub) and email.
const withCustomer = async (res: Res, fn: (who: CustomerIdentity) => Promise<unknown>): Promise<Response> => {
  const email = getAuth0Email(res.locals.auth);
  const sub = res.locals.auth?.sub;

  if (!email || typeof sub !== 'string' || !sub.trim()) {
    return res.status(403).json({ success: false, message: 'token does not carry an email and user id' });
  }

  try {
    return res.status(200).json({ success: true, ...((await fn({ auth0UserId: sub.trim(), email })) as object) });
  } catch (error) {
    if (error instanceof ProfileError) {
      return res.status(error.status).json({ success: false, reason: error.reason, message: error.message });
    }

    console.error('profile request failed', error);

    return res.status(500).json({ success: false, message: 'profile request failed' });
  }
};

/** GET /v2/me/profile */
export const getMyProfile = (_req: Request, res: Res): Promise<Response> =>
  withCustomer(res, async (who) => ({ profile: await getProfile(who) }));

/** POST /v2/me/whatsapp/code { whatsapp, locale? } -> sends a WhatsApp code. */
export const postWhatsappCode = (req: Request, res: Res): Promise<Response> =>
  withCustomer(res, async (who) => {
    const body = (req.body || {}) as { whatsapp?: unknown; locale?: unknown };
    const locale = typeof body.locale === 'string' && /^[a-z]{2}$/.test(body.locale) ? body.locale : undefined;

    return startWhatsappChange(who, body.whatsapp, locale);
  });

/** POST /v2/me/whatsapp/verify { code } -> saves the number when the code matches. */
export const postWhatsappVerify = (req: Request, res: Res): Promise<Response> =>
  withCustomer(res, async (who) => ({
    profile: await confirmWhatsappChange(who, (req.body as { code?: unknown })?.code),
  }));

/** DELETE /v2/me/whatsapp */
export const deleteWhatsapp = (_req: Request, res: Res): Promise<Response> =>
  withCustomer(res, async (who) => ({ profile: await removeWhatsapp(who) }));

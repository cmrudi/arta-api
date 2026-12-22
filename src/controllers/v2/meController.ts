import { Request, Response } from 'express';

import { AuthenticatedLocals, getAuth0Email } from '../../middlewares/auth0BearerAuth';
import {
  confirmWhatsappChange,
  getProfile,
  ProfileError,
  removeWhatsapp,
  startWhatsappChange,
} from '../../services/customerProfileService';

type Res = Response<unknown, AuthenticatedLocals>;

const withEmail = async (res: Res, fn: (email: string) => Promise<unknown>): Promise<Response> => {
  const email = getAuth0Email(res.locals.auth);

  if (!email) {
    return res.status(403).json({ success: false, message: 'token does not carry an email claim' });
  }

  try {
    return res.status(200).json({ success: true, ...((await fn(email)) as object) });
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
  withEmail(res, async (email) => ({ profile: await getProfile(email) }));

/** POST /v2/me/whatsapp/code { whatsapp, locale? } -> sends a WhatsApp code. */
export const postWhatsappCode = (req: Request, res: Res): Promise<Response> =>
  withEmail(res, async (email) => {
    const body = (req.body || {}) as { whatsapp?: unknown; locale?: unknown };
    const locale = typeof body.locale === 'string' && /^[a-z]{2}$/.test(body.locale) ? body.locale : undefined;

    return startWhatsappChange(email, body.whatsapp, locale);
  });

/** POST /v2/me/whatsapp/verify { code } -> saves the number when the code matches. */
export const postWhatsappVerify = (req: Request, res: Res): Promise<Response> =>
  withEmail(res, async (email) => ({
    profile: await confirmWhatsappChange(email, (req.body as { code?: unknown })?.code),
  }));

/** DELETE /v2/me/whatsapp */
export const deleteWhatsapp = (_req: Request, res: Res): Promise<Response> =>
  withEmail(res, async (email) => ({ profile: await removeWhatsapp(email) }));

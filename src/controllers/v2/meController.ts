import { Request, Response } from 'express';

import { AuthenticatedLocals, getAuth0Email, getAuth0UserId } from '../../middlewares/auth0BearerAuth';
import {
  confirmWhatsappChange,
  createProfileIfMissing,
  getProfile,
  CustomerIdentity,
  ProfileError,
  removeWhatsapp,
  startWhatsappChange,
  updateName,
} from '../../services/customerProfileService';

type Res = Response<unknown, AuthenticatedLocals>;

// The customer is identified only by the token: its Arta userId (user_id claim,
// when the Auth0 Action added it), its Auth0 user id (sub) and its verified email.
const withCustomer = async (res: Res, fn: (who: CustomerIdentity) => Promise<unknown>): Promise<Response> => {
  const auth = res.locals.auth;
  const userId = getAuth0UserId(auth);
  // An email the token marks unverified is not used to find or create a profile.
  const email = auth?.email_verified === false ? undefined : getAuth0Email(auth);
  const sub = auth?.sub;
  const claim = (k: string): string | undefined => {
    const v = auth?.[k];

    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  };

  if (typeof sub !== 'string' || !sub.trim() || (!userId && !email)) {
    return res.status(403).json({ success: false, message: 'token does not carry a user id or an email' });
  }

  try {
    return res.status(200).json({ success: true, ...((await fn({ userId, auth0UserId: sub.trim(), email, firstName: claim('given_name'), lastName: claim('family_name') })) as object) });
  } catch (error) {
    if (error instanceof ProfileError) {
      return res.status(error.status).json({ success: false, reason: error.reason, message: error.message });
    }

    console.error('profile request failed', error);

    return res.status(500).json({ success: false, message: 'profile request failed' });
  }
};

/** POST /v2/profile/create -> { profile, created }: called by the shop after login; no-op if the profile exists. */
export const createMyProfile = (_req: Request, res: Res): Promise<Response> =>
  withCustomer(res, (who) => createProfileIfMissing(who));

/** GET /v2/me/profile */
export const getMyProfile = (_req: Request, res: Res): Promise<Response> =>
  withCustomer(res, async (who) => ({ profile: await getProfile(who) }));

/** PUT /v2/me/profile { firstName, lastName } */
export const putMyProfile = (req: Request, res: Res): Promise<Response> =>
  withCustomer(res, async (who) => {
    const body = (req.body || {}) as { firstName?: unknown; lastName?: unknown };

    return { profile: await updateName(who, body.firstName, body.lastName) };
  });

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

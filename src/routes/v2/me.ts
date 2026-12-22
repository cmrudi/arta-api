import { Router } from 'express';

import { createMyProfile, deleteWhatsapp, getMyProfile, postWhatsappCode, postWhatsappVerify, putMyProfile } from '../../controllers/v2/meController';
import { requireAuth0EndUser } from '../../middlewares/auth0EndUserAuth';

// The signed-in customer's own profile (shop profile page). Authorized with the
// browser's Auth0 ID token; the email always comes from the token, never the body.
const meRouter = Router();

// Called by the shop's /auth-callback page right after login (not awaited there).
meRouter.post('/profile/create', requireAuth0EndUser, createMyProfile);
meRouter.get('/me/profile', requireAuth0EndUser, getMyProfile);
meRouter.put('/me/profile', requireAuth0EndUser, putMyProfile);
meRouter.post('/me/whatsapp/code', requireAuth0EndUser, postWhatsappCode);
meRouter.post('/me/whatsapp/verify', requireAuth0EndUser, postWhatsappVerify);
meRouter.delete('/me/whatsapp', requireAuth0EndUser, deleteWhatsapp);

export default meRouter;

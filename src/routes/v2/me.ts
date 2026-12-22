import { Router } from 'express';

import { createMyProfile, deleteWhatsapp, getMyProfile, postWhatsappCode, postWhatsappVerify, putMyProfile } from '../../controllers/v2/meController';
import { requireAuth0Customer } from '../../middlewares/auth0EndUserAuth';

// The signed-in customer's own profile (shop profile page). Authorized with the
// browser's Auth0 ID token; the customer is found by the token's userId claim
// (else its verified email), never by anything in the body.
const meRouter = Router();

// Called by the shop's /auth-callback page right after login (not awaited there).
meRouter.post('/profile/create', requireAuth0Customer, createMyProfile);
meRouter.get('/me/profile', requireAuth0Customer, getMyProfile);
meRouter.put('/me/profile', requireAuth0Customer, putMyProfile);
meRouter.post('/me/whatsapp/code', requireAuth0Customer, postWhatsappCode);
meRouter.post('/me/whatsapp/verify', requireAuth0Customer, postWhatsappVerify);
meRouter.delete('/me/whatsapp', requireAuth0Customer, deleteWhatsapp);

export default meRouter;

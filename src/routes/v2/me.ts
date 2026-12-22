import { Router } from 'express';

import { deleteWhatsapp, getMyEsims, getMyProfile, postWhatsappCode, postWhatsappVerify, putMyProfile } from '../../controllers/v2/meController';
import { requireAuth0Customer } from '../../middlewares/auth0EndUserAuth';

// The signed-in customer's own profile (shop profile page). Authorized with the
// browser's Auth0 ID token; the customer is found by the token's userId claim
// (else its verified email), never by anything in the body.
const meRouter = Router();

meRouter.get('/me/profile', requireAuth0Customer, getMyProfile);
meRouter.get('/me/esims', requireAuth0Customer, getMyEsims);
meRouter.put('/me/profile', requireAuth0Customer, putMyProfile);
meRouter.post('/me/whatsapp/code', requireAuth0Customer, postWhatsappCode);
meRouter.post('/me/whatsapp/verify', requireAuth0Customer, postWhatsappVerify);
meRouter.delete('/me/whatsapp', requireAuth0Customer, deleteWhatsapp);

export default meRouter;

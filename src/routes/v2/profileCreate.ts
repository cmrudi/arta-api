import { Router } from 'express';

import { postProfileCreate, postWhatsappLoginCode, requireAuth0ActionSecret } from '../../controllers/v2/profileCreateController';

// Server-to-server, for Auth0 Actions only (shared secret): the post-login Action
// creates the customer's profile on their first login; the custom phone provider
// Action has a WhatsApp login code delivered. Not for browsers.
const profileCreateRouter = Router();

profileCreateRouter.post('/profile/create', requireAuth0ActionSecret, postProfileCreate);
profileCreateRouter.post('/auth/whatsapp-code', requireAuth0ActionSecret, postWhatsappLoginCode);

export default profileCreateRouter;

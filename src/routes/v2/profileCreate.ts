import { Router } from 'express';

import { postProfileCreate, requireAuth0ActionSecret } from '../../controllers/v2/profileCreateController';

// Server-to-server: the Auth0 post-login Action creates the customer's profile on
// their first login. Not for browsers.
const profileCreateRouter = Router();

profileCreateRouter.post('/profile/create', requireAuth0ActionSecret, postProfileCreate);

export default profileCreateRouter;

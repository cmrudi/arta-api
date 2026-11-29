import { Router } from 'express';

import { getSimByIccid, putSimEmail } from '../../controllers/v2/simController';
import { requireAuth0EndUser } from '../../middlewares/auth0EndUserAuth';

const simRouter = Router();

// End-user route: authorized with the browser's Auth0 ID token, not an
// API-audience machine token.
simRouter.put('/sim/email', requireAuth0EndUser, putSimEmail);

// Public: ICCID -> SimId for the shop's /simcard/:iccid page (no personal data).
simRouter.get('/sim/iccid/:iccid', getSimByIccid);

export default simRouter;

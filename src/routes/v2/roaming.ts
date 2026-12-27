import { Router } from 'express';

import { getRoamingPackages } from '../../controllers/v2/roamingController';

const roamingRouter = Router();

// Public: POST /roaming/telkomsel|indosat/packages {msisdn, preview?}. The number goes in the
// body so it stays out of URLs and access logs; nothing is stored.
roamingRouter.post('/roaming/:operator/packages', getRoamingPackages);

export default roamingRouter;

import { Router } from 'express';

import {
  getAdminPartner,
  getAdminPartners,
  getAdminPartnerOrdersHandler,
  postAdminPartner,
  getMyPartner,
  getMyPartnerOrders,
  patchMyPartnerKey,
  getPartnerKeyExists,
  patchAdminPartner,
  patchAdminPartnerType,
  patchAdminPartnerName,
  postRegisterPartner,
} from '../../controllers/v2/partnerController';
import { requireAuth0Bearer } from '../../middlewares/auth0BearerAuth';
import { requireAuth0EndUser } from '../../middlewares/auth0EndUserAuth';
import { requireAnyAuth0Role, requireAuth0Role } from '../../middlewares/auth0RoleAuth';
import { PARTNER_LIST_ROLES } from '../../models/partner';
import { PARTNER_PAYOUT_ROLE } from '../../models/partnerPayout';

const partnerRouter = Router();

// Public: the registration form checks a key while the user types.
partnerRouter.get('/partner/keys/:key/exists', getPartnerKeyExists);

// Partner portal: the logged-in partner's own token. The account is the one for
// the token's email; the request body never names an email or partnerId.
partnerRouter.post('/partner/register', requireAuth0EndUser, postRegisterPartner);
partnerRouter.get('/partner/me', requireAuth0EndUser, getMyPartner);
partnerRouter.get('/partner/me/orders', requireAuth0EndUser, getMyPartnerOrders);
partnerRouter.patch('/partner/me/key', requireAuth0EndUser, patchMyPartnerKey);

// Finance (same role as payouts): look partners up; change a login email, key
// or name. The partnerId never changes.
const requireFinance = [requireAuth0Bearer, requireAuth0Role(PARTNER_PAYOUT_ROLE)];
// Customer service may also read the partner list and add new partners.
const requirePartnerListReader = [requireAuth0Bearer, requireAnyAuth0Role(PARTNER_LIST_ROLES)];

partnerRouter.get('/admin/partners', requirePartnerListReader, getAdminPartners);
partnerRouter.post('/admin/partners', requirePartnerListReader, postAdminPartner);
partnerRouter.get('/admin/partners/:partnerId', requireFinance, getAdminPartner);
partnerRouter.get('/admin/partners/:partnerId/orders', requirePartnerListReader, getAdminPartnerOrdersHandler);
partnerRouter.patch('/admin/partners/:partnerId', requireFinance, patchAdminPartner);
partnerRouter.patch('/admin/partners/:partnerId/type', requirePartnerListReader, patchAdminPartnerType);
partnerRouter.patch('/admin/partners/:partnerId/name', requirePartnerListReader, patchAdminPartnerName);

export default partnerRouter;

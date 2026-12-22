import { Router } from 'express';

import distributorRouter from './distributor';
import meRouter from './me';
import orderInternalRouter from './orderInternal';
import ordersRouter from './orders';
import partnerRouter from './partner';
import partnerPayoutRouter from './partnerPayout';
import productMappingsRouter from './productMappings';
import profileCreateRouter from './profileCreate';
import promotionRouter from './promotion';
import refundRouter from './refund';
import regionsRouter from './regions';
import roamingRouter from './roaming';
import simRouter from './sim';
import simCheckRouter from './simCheck';
import simReviewRouter from './simReview';

const v2Router = Router();

v2Router.use(distributorRouter);
v2Router.use(meRouter);
v2Router.use(orderInternalRouter);
v2Router.use(ordersRouter);
v2Router.use(partnerRouter);
v2Router.use(partnerPayoutRouter);
v2Router.use(productMappingsRouter);
v2Router.use(profileCreateRouter);
v2Router.use(promotionRouter);
v2Router.use(refundRouter);
v2Router.use(regionsRouter);
v2Router.use(roamingRouter);
v2Router.use(simRouter);
v2Router.use(simCheckRouter);
v2Router.use(simReviewRouter);

export default v2Router;

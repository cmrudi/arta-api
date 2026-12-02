import { randomUUID } from 'crypto';

import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

import {
  createOrder,
  findProductByProductCode,
  getOrderById,
  getRegionByCode,
  getSimInventoryByIccid,
  markSimInventoryUsed,
  querySimCardsByIccid,
  storeSim,
  updateOrderStatus,
} from '../lib/dynamoDb';
import { OrderItem } from '../models/order';
import { sendInternalOrderConfirm } from './brevoService';
import { createXploriOrder } from './xploriService';

const XPLORI_PROVIDER = 'xplori';
const MONTNETS_PROVIDER = 'montnets';
const MONTNETS_TOPUP_FUNCTION = 'montnetsTopup';
const PHYSICAL_SIM_TYPE = '0';

export type CreateInternalOrderPayload = {
  email?: string;
  productCode: string;
  iccid: string;
  customerName?: string;
  customerPhone?: string;
};

type CreateInternalOrderSuccess = {
  success: true;
  order: {
    orderId: string;
    productCode: string;
    price: number;
    status: string;
  };
  /** Xplori: the provisioned SIM. Montnets: not set yet (made on Montnets' callback). */
  sim?: {
    simId: string;
    iccid: string;
    simSerial: string;
    startUsingDate?: string;
  };
};

type CreateInternalOrderError = {
  success: false;
  reason:
    | 'PRODUCT_NOT_FOUND'
    | 'PRODUCT_NOT_XPLORI'
    | 'PRODUCT_NOT_PHYSICAL'
    | 'PRODUCT_NOT_AVAILABLE'
    | 'SIM_NOT_MONTNETS'
    | 'SIM_ALREADY_ACTIVE'
    | 'PROVIDER_FAILED';
  message: string;
};

export type CreateInternalOrderResult =
  | CreateInternalOrderSuccess
  | CreateInternalOrderError;

const parseNumber = (value: unknown): number => {
  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : 0;
};

// Use nullish coalescing so numeric values like 0 (e.g. simType stored as a
// DynamoDB Number) are preserved rather than collapsing to '' via `0 || ''`.
const normalizeString = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value).trim();

export const createInternalOrder = async (
  payload: CreateInternalOrderPayload,
): Promise<CreateInternalOrderResult> => {
  const productResult = await findProductByProductCode(payload.productCode);
  const product = (productResult.Items || [])[0] as Record<string, unknown> | undefined;

  if (!product) {
    return {
      success: false,
      reason: 'PRODUCT_NOT_FOUND',
      message: 'product mapping not found',
    };
  }

  const provider = normalizeString(product.provider).toLowerCase();

  if (provider === MONTNETS_PROVIDER) {
    return createMontnetsSimOrder(payload, product);
  }

  const xploriProductId = normalizeString(product.xploriProductId);

  if (provider !== XPLORI_PROVIDER || !xploriProductId) {
    return {
      success: false,
      reason: 'PRODUCT_NOT_XPLORI',
      message: 'product is not a xplori product or is missing xploriProductId',
    };
  }

  // simType '0' means a physical SIM — this internal flow only provisions physical SIMs.
  if (normalizeString(product.simType) !== PHYSICAL_SIM_TYPE) {
    return {
      success: false,
      reason: 'PRODUCT_NOT_PHYSICAL',
      message: 'product is not a physical sim (simType must be 0)',
    };
  }

  const price = parseNumber(product.price) * 1000;

  const order: OrderItem = {
    orderId: randomUUID(),
    email: payload.email,
    customerName: payload.customerName,
    customerPhone: payload.customerPhone,
    productCode: payload.productCode,
    iccid: payload.iccid,
    price,
    paymentType: 'internal',
    orderType: 'sim',
    provider: XPLORI_PROVIDER,
    createdAt: new Date().toISOString(),
    status: 'PAID',
  };
  console.log('Creating internal xplori order:', order);

  await createOrder(order);

  const orderId = String(order.orderId);

  let xploriResult;
  try {
    xploriResult = await createXploriOrder({
      bookingId: orderId,
      sku: xploriProductId,
      productId: xploriProductId,
      simId: payload.iccid,
    });
  } catch (error) {
    await updateOrderStatus(orderId, 'SIM_FAILED');

    return {
      success: false,
      reason: 'PROVIDER_FAILED',
      message: error instanceof Error ? error.message : 'xplori order failed',
    };
  }

  // Xplori provisioned the SIM successfully — mark the order fulfilled.
  await updateOrderStatus(orderId, 'ORDER_FULFILLED');

  const simRecord = {
    SimId: randomUUID(),
    iccid: payload.iccid,
    simSerial: xploriResult.simSerial,
    orderId,
    email: payload.email,
    firstRegion: product.regionCode,
    provider: XPLORI_PROVIDER,
    simType: normalizeString(product.simType),
    status: 'SIM_CREATED',
    startUsingDate: xploriResult.startUsingDate,
    createdAt: new Date().toISOString(),
  };
  await storeSim(simRecord);

  await updateOrderStatus(orderId, 'ESIM_PUBLISHED');

  // Mark the inventory iccid as used now that the order is published.
  // Best-effort — the order is already fulfilled, so don't fail it on this.
  try {
    await markSimInventoryUsed(payload.iccid, orderId, new Date().toISOString());
  } catch (error) {
    console.error('Failed to mark inventory iccid as used', {
      orderId,
      iccid: payload.iccid,
      error: error instanceof Error ? error.message : error,
    });
  }

  // Best-effort internal notification — never block fulfillment on email.
  try {
    const regionResult = await getRegionByCode(String(product.regionCode || ''));
    const regionName = normalizeString(regionResult.Item?.name) || String(product.regionCode || '');

    await sendInternalOrderConfirm({
      email: payload.email,
      region: regionName,
      plan: normalizeString(product.balance),
      validity: `${normalizeString(product.validity)} Hari`,
      orderType: 'sim',
      price,
      iccid: payload.iccid,
    });
  } catch (error) {
    console.error('Failed to send internal order confirmation email', {
      orderId,
      error: error instanceof Error ? error.message : error,
    });
  }

  return {
    success: true,
    order: {
      orderId,
      productCode: payload.productCode,
      price,
      status: 'ESIM_PUBLISHED',
    },
    sim: {
      simId: String(simRecord.SimId),
      iccid: payload.iccid,
      simSerial: xploriResult.simSerial,
      startUsingDate: xploriResult.startUsingDate,
    },
  };
};

const lambdaClient = new LambdaClient({});

/**
 * First package for an empty Montnets SIM card, ordered by an admin (no payment).
 * Same path as a shop purchase: a PAID orderType "sim" Order, then montnetsTopup
 * places the addpack (PAID -> TOP_UP_ORDERED). Montnets' callback finishes it:
 * SIMCards row, inventory USED, order SIM_PUBLISHED and the emails.
 */
const createMontnetsSimOrder = async (
  payload: CreateInternalOrderPayload,
  product: Record<string, unknown>,
): Promise<CreateInternalOrderResult> => {
  if (
    product.enabled !== true
    || product.topupEnabled !== true
    || !normalizeString(product.montnetsPackCode)
  ) {
    return {
      success: false,
      reason: 'PRODUCT_NOT_AVAILABLE',
      message: 'this Montnets plan is not enabled for SIM cards',
    };
  }

  const inventory = (await getSimInventoryByIccid(payload.iccid)).Item;

  if (!inventory || normalizeString(inventory.provider).toLowerCase() !== MONTNETS_PROVIDER) {
    return {
      success: false,
      reason: 'SIM_NOT_MONTNETS',
      message: 'ICCID is not a Montnets card in SIMCardInventory',
    };
  }

  if (((await querySimCardsByIccid(payload.iccid)).Items || []).length > 0) {
    return {
      success: false,
      reason: 'SIM_ALREADY_ACTIVE',
      message: 'this SIM card already has a plan; add more as a top-up',
    };
  }

  const price = parseNumber(product.price) * 1000;
  const orderId = randomUUID();

  const order: OrderItem = {
    orderId,
    email: payload.email,
    customerName: payload.customerName,
    customerPhone: payload.customerPhone,
    productCode: payload.productCode,
    iccid: payload.iccid,
    price,
    paymentType: 'internal',
    orderType: 'sim',
    provider: MONTNETS_PROVIDER,
    createdAt: new Date().toISOString(),
    status: 'PAID',
  };
  console.log('Creating internal montnets SIM card order:', order);

  await createOrder(order);

  // Wait for the addpack request so the admin sees right away if Montnets refused it.
  try {
    const response = await lambdaClient.send(
      new InvokeCommand({
        FunctionName: MONTNETS_TOPUP_FUNCTION,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify({ orderId })),
      }),
    );

    if (response.FunctionError) {
      console.error('montnetsTopup failed for internal order', {
        orderId,
        payload: response.Payload ? Buffer.from(response.Payload).toString() : '',
      });
    }
  } catch (error) {
    console.error('Failed to invoke montnetsTopup for internal order', {
      orderId,
      error: error instanceof Error ? error.message : error,
    });
  }

  const saved = (await getOrderById(orderId)).Item || {};
  const status = normalizeString(saved.status) || 'PAID';

  if (status === 'PROVIDER_FAILED' || status === 'PAID') {
    return {
      success: false,
      reason: 'PROVIDER_FAILED',
      message: normalizeString(saved.providerError)
        || `Montnets did not accept the package (order ${orderId} is ${status})`,
    };
  }

  return {
    success: true,
    order: {
      orderId,
      productCode: payload.productCode,
      price,
      status,
    },
  };
};

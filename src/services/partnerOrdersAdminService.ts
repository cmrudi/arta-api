import {
  getPartnerWallet,
  queryAllOrdersByPartnerId,
  queryAllOrdersByPartnerKey,
  querySimCardsByOrderId,
  scanPartnerCommissions,
} from '../lib/dynamoDb';
import { findPartnerById } from './partnerService';
import { PartnerAccount, isPartnerId } from '../models/partner';

/**
 * Admin partner detail: every order a partner brought in, with its order
 * status, SIM status and commission. The commission rules mirror the
 * partnerCommissionCredit Lambda (lambdas/partnerCommissionCredit/credit.mjs):
 *
 *   - only delivered orders earn (ESIM_PUBLISHED, SIM_PUBLISHED, TOP_UP_COMPLETED);
 *   - refunded orders (or with a refund pending) never earn;
 *   - eSIM / SIM orders are credited when the SIM is activated
 *     (SIMCards.status IN_USE / USED_UP / EXPIRED), top-ups when delivered;
 *   - rate: PartnerCommission `<productCode>#<partnerType>`, else
 *     `default#<partnerType>`; commissionAmount wins, else commissionPercent
 *     of the price, rounded to the rupiah.
 *
 * What was actually paid is on the order (partnerCommission,
 * partnerCommissionCreditedAt); for the rest the amount is the expected one.
 */

export const COMMISSION_STATUSES = [
  'CREDITED', // paid into the wallet
  'PENDING_ACTIVATION', // delivered, waiting for the customer to activate the eSIM / SIM
  'AWAITING_CREDIT', // activated or a delivered top-up, but not credited (e.g. activated before 2026-01-28 with no record, or a failed credit)
  'NO_RATE', // delivered, but no PartnerCommission row for this product and partner type
  'REFUNDED', // refunded, or a refund is pending
  'IN_PROGRESS', // paid, still being delivered
  'FAILED', // delivery failed
  'NOT_PAID', // never paid (CREATED / PAYMENT_EXPIRED)
] as const;
export type CommissionStatus = (typeof COMMISSION_STATUSES)[number];

const DELIVERED = new Set(['ESIM_PUBLISHED', 'SIM_PUBLISHED', 'TOP_UP_COMPLETED']);
const NOT_PAID = new Set(['CREATED', 'PAYMENT_EXPIRED']);
const FAILED = new Set(['PROVIDER_FAILED', 'SIM_FAILED']);
const ACTIVATED = new Set(['IN_USE', 'USED_UP', 'EXPIRED']);

const num = (value: unknown): number => {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
};

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

const isRefunded = (order: Record<string, unknown>): boolean => {
  const refundStatus = str(order.refundStatus);
  if (refundStatus) return refundStatus === 'REFUNDED' || refundStatus === 'PENDING_REVIEW';
  // Older refunds only left an amount on the order.
  return num(order.refund) > 0;
};

export const commissionFor = (row: Record<string, unknown> | undefined, price: number): number => {
  if (!row) return 0;
  const amount = num(row.commissionAmount);
  if (amount > 0) return Math.round(amount);
  const percent = num(row.commissionPercent);
  return percent > 0 ? Math.round((price * percent) / 100) : 0;
};

/** Run `fn` over `items`, at most `limit` at a time, keeping the order. */
const mapLimit = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

export type PartnerOrderCommission = {
  status: CommissionStatus;
  /** Paid amount when CREDITED, otherwise what it would earn (0 when it earns nothing). */
  amount: number;
  creditedAt?: string;
  /** The PartnerCommission row the amount comes from (product row or default#<type>). */
  commissionId?: string;
};

export type PartnerOrderView = {
  orderId: string;
  createdAt: string;
  orderType: string;
  productCode: string;
  price: number;
  status: string;
  email?: string;
  customerName?: string;
  iccid?: string;
  promoCode?: string;
  /** SIMCards status (ESIM_CREATED, IN_USE, USED_UP, EXPIRED, CANCELLED, ...); empty for top-ups. */
  simStatus?: string;
  refundStatus?: string;
  commission: PartnerOrderCommission;
};

export type PartnerOrdersSummary = {
  orders: number;
  paidOrders: number;
  revenue: number;
  byStatus: Record<CommissionStatus, { count: number; amount: number }>;
};

export type AdminPartnerOrdersResult =
  | {
      success: true;
      partner: PartnerAccount & { balance: number; onHold: number; totalCredited: number; totalPaidOut: number };
      summary: PartnerOrdersSummary;
      items: PartnerOrderView[];
    }
  | { success: false; status: number; reason: string; message: string };

const commissionOf = (
  order: Record<string, unknown>,
  simStatus: string,
  rate: { row?: Record<string, unknown>; commissionId?: string },
): PartnerOrderCommission => {
  const status = str(order.status);
  const price = num(order.price);

  if (order.partnerCommissionCreditedAt) {
    return {
      status: 'CREDITED',
      amount: num(order.partnerCommission),
      creditedAt: str(order.partnerCommissionCreditedAt),
      ...(rate.commissionId ? { commissionId: rate.commissionId } : {}),
    };
  }
  if (NOT_PAID.has(status)) return { status: 'NOT_PAID', amount: 0 };
  if (FAILED.has(status)) return { status: 'FAILED', amount: 0 };
  if (!DELIVERED.has(status)) return { status: 'IN_PROGRESS', amount: commissionFor(rate.row, price), commissionId: rate.commissionId };
  if (isRefunded(order)) return { status: 'REFUNDED', amount: 0 };

  const amount = commissionFor(rate.row, price);
  if (!amount) return { status: 'NO_RATE', amount: 0 };

  const activated = str(order.orderType) === 'topup' || ACTIVATED.has(simStatus);
  return { status: activated ? 'AWAITING_CREDIT' : 'PENDING_ACTIVATION', amount, commissionId: rate.commissionId };
};

export const getAdminPartnerOrders = async (partnerId: string): Promise<AdminPartnerOrdersResult> => {
  if (!isPartnerId(partnerId)) {
    return { success: false, status: 400, reason: 'INVALID_PARTNER_ID', message: 'partnerId looks like PTN-XXXXXXXX' };
  }

  const account = await findPartnerById(partnerId);
  if (!account) {
    return { success: false, status: 404, reason: 'PARTNER_NOT_FOUND', message: 'partner not found' };
  }

  // Orders are linked by partnerId, but some (e.g. top-ups) only carry the
  // affiliate key, so also look up the current and previous keys. An order
  // that names a different partnerId belongs to that partner (a freed key
  // can be claimed by someone else).
  const keys = [account.key, ...(account.previousKeys || [])].filter(Boolean);
  const [byId, byKeys, walletResult, rows] = await Promise.all([
    queryAllOrdersByPartnerId(partnerId),
    Promise.all(keys.map((key) => queryAllOrdersByPartnerKey(key))),
    getPartnerWallet(partnerId),
    scanPartnerCommissions(),
  ]);

  const orders = new Map<string, Record<string, unknown>>();
  for (const order of [...byId, ...byKeys.flat()]) {
    const orderPartnerId = str(order.partnerId);
    if (orderPartnerId && orderPartnerId !== partnerId) continue;
    orders.set(str(order.orderId), order);
  }

  const partnerType = num(account.partnerType);
  const rowById = new Map(rows.map((row) => [str(row.commissionId), row]));
  const rateFor = (productCode: string) => {
    const productId = `${productCode}#${partnerType}`;
    if (rowById.has(productId)) return { row: rowById.get(productId), commissionId: productId };
    const defaultId = `default#${partnerType}`;
    return rowById.has(defaultId) ? { row: rowById.get(defaultId), commissionId: defaultId } : {};
  };

  const list = [...orders.values()].sort((a, b) => str(b.createdAt).localeCompare(str(a.createdAt)));

  // SIM status only matters for paid eSIM / SIM orders.
  const simStatuses = await mapLimit(list, 10, async (order) => {
    if (str(order.orderType) === 'topup' || NOT_PAID.has(str(order.status))) return '';
    const sims = await querySimCardsByOrderId(str(order.orderId));
    const activated = sims.find((sim) => ACTIVATED.has(str(sim.status)));
    return str((activated || sims[0] || {}).status);
  });

  const items: PartnerOrderView[] = list.map((order, index) => {
    const simStatus = simStatuses[index];
    const view: PartnerOrderView = {
      orderId: str(order.orderId),
      createdAt: str(order.createdAt),
      orderType: str(order.orderType) || 'esim',
      productCode: str(order.productCode),
      price: num(order.price),
      status: str(order.status),
      commission: commissionOf(order, simStatus, rateFor(str(order.productCode))),
    };
    if (order.email) view.email = str(order.email);
    if (order.customerName) view.customerName = str(order.customerName);
    if (order.iccid) view.iccid = str(order.iccid);
    if (order.promoCode) view.promoCode = str(order.promoCode);
    if (simStatus) view.simStatus = simStatus;
    if (order.refundStatus) view.refundStatus = str(order.refundStatus);
    return view;
  });

  const byStatus = Object.fromEntries(COMMISSION_STATUSES.map((status) => [status, { count: 0, amount: 0 }])) as PartnerOrdersSummary['byStatus'];
  for (const item of items) {
    byStatus[item.commission.status].count += 1;
    byStatus[item.commission.status].amount += item.commission.amount;
  }
  const paid = items.filter((item) => !NOT_PAID.has(item.status));

  const wallet = walletResult.Item || {};
  return {
    success: true,
    partner: {
      ...account,
      balance: num(wallet.balance),
      onHold: num(wallet.onHold),
      totalCredited: num(wallet.totalCredited),
      totalPaidOut: num(wallet.totalPaidOut),
    },
    summary: {
      orders: items.length,
      paidOrders: paid.length,
      revenue: paid.filter((item) => item.commission.status !== 'REFUNDED').reduce((sum, item) => sum + item.price, 0),
      byStatus,
    },
    items,
  };
};

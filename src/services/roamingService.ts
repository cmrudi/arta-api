import { getRegionByCode, queryProductMappingsByRegionAndProvider } from '../lib/dynamoDb';

// Roaming packages for an Indonesian operator's own number, bought through IAK.
// They are not eSIMs: the package is added to the customer's existing number.
const IAK_PROVIDER = 'iak';

type Operator = {
  key: string;
  name: string;
  /** Number prefixes (after normalising to 08...) that belong to the operator. */
  prefixes: string[];
  /** Regions (Region.provider = iak) whose packages the operator's numbers can buy. */
  regionCodes: string[];
};

const OPERATORS: Record<string, Operator> = {
  telkomsel: {
    key: 'telkomsel',
    name: 'Telkomsel',
    // Telkomsel prepaid (simPATI / Kartu As / by.U) and Halo.
    prefixes: ['0811', '0812', '0813', '0821', '0822', '0823', '0851', '0852', '0853'],
    regionCodes: ['tsel-roaming-sa'],
  },
  indosat: {
    key: 'indosat',
    name: 'IM3',
    // Indosat IM3 only; Tri (0895-0899) is the same company but another network brand.
    prefixes: ['0814', '0815', '0816', '0855', '0856', '0857', '0858'],
    regionCodes: ['im3-roaming-sa'],
  },
};

export type RoamingPackage = {
  code: string;
  name: string;
  gb: number;
  balance: string;
  validity: number;
  /** Price in thousand rupiah, e.g. 275 = Rp 275.000. */
  price: number;
  /** Call minutes and SMS included (combo packages); 0 for internet-only. */
  minutes: number;
  sms: number;
  type: 'combo' | 'internet';
  /** Package line taken from the product code, e.g. umroh or haji. */
  group: string;
  /** What the quota is made of, e.g. main and transit quota; '' when not set. */
  description: string;
};

export type RoamingRegion = {
  regionCode: string;
  name: string;
  shopImageUrl: string;
  packages: RoamingPackage[];
};

export type RoamingLookupResult =
  | { success: true; msisdn: string; operator: string; operatorName: string; regions: RoamingRegion[] }
  | { success: false; reason: 'INVALID_NUMBER' | 'WRONG_OPERATOR' | 'UNKNOWN_OPERATOR'; message: string };

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value));

/** 0812..., 62812..., +62 812-... -> 0812...; null when it is not an Indonesian mobile number. */
export const normalizeMsisdn = (raw: string): string | null => {
  let digits = raw.replace(/[\s\-.()]/g, '');

  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('62')) digits = `0${digits.slice(2)}`;
  else if (digits.startsWith('8')) digits = `0${digits}`;

  return /^08\d{8,11}$/.test(digits) ? digits : null;
};

// Umroh first, then Haji; internet-only before combo; then cheapest first.
const GROUP_ORDER = ['umroh', 'haji'];
const rank = (list: string[], value: string): number => (list.includes(value) ? list.indexOf(value) : list.length);

const groupOf = (code: string): string => {
  const match = /^(?:tsel-roamax|im3-roaming)-([a-z]+)-/.exec(code);
  return match ? match[1] : 'other';
};

const toPackage = (product: Record<string, unknown>): RoamingPackage | null => {
  const code = str(product.code);
  const price = Number(product.price);

  if (!code || !Number.isFinite(price)) return null;

  const minutes = Number(product.minutes) || 0;
  const sms = Number(product.sms) || 0;

  return {
    code,
    name: str(product.name) || code,
    gb: Number(product.gb) || 0,
    balance: str(product.balance) || `${str(product.gb)}GB`,
    validity: Number(product.validity) || 0,
    price,
    minutes,
    sms,
    type: minutes > 0 || sms > 0 ? 'combo' : 'internet',
    group: groupOf(code),
    description: str(product.description),
  };
};

/**
 * Public lookup for the shop's /roaming page: checks the customer's number belongs
 * to the operator, then lists the roaming packages it can buy. The regions are
 * hidden (Region.enabled false) and the packages never show on region pages
 * (disableFirstPurchase), so this is the only place they are listed.
 * preview also lists packages not yet enabled (for testing the page).
 */
export const findRoamingPackages = async (
  operatorKey: string,
  rawMsisdn: string,
  preview = false,
): Promise<RoamingLookupResult> => {
  const operator = OPERATORS[operatorKey.toLowerCase()];

  if (!operator) {
    return { success: false, reason: 'UNKNOWN_OPERATOR', message: 'unknown operator' };
  }

  const msisdn = normalizeMsisdn(rawMsisdn);

  if (!msisdn) {
    return { success: false, reason: 'INVALID_NUMBER', message: 'msisdn must be an Indonesian mobile number' };
  }
  if (!operator.prefixes.includes(msisdn.slice(0, 4))) {
    return { success: false, reason: 'WRONG_OPERATOR', message: `msisdn is not a ${operator.name} number` };
  }

  const regions = await Promise.all(
    operator.regionCodes.map(async (regionCode): Promise<RoamingRegion | null> => {
      const [region, products] = await Promise.all([
        getRegionByCode(regionCode).then((r) => r.Item),
        queryProductMappingsByRegionAndProvider(regionCode, IAK_PROVIDER),
      ]);

      if (!region || str(region.provider).toLowerCase() !== IAK_PROVIDER) return null;

      const packages = products
        .filter((product) => product.enabled === true || preview)
        .map(toPackage)
        .filter((pkg): pkg is RoamingPackage => pkg !== null)
        .sort((a, b) => rank(GROUP_ORDER, a.group) - rank(GROUP_ORDER, b.group)
          || rank(['internet', 'combo'], a.type) - rank(['internet', 'combo'], b.type)
          || a.price - b.price);

      return {
        regionCode,
        name: str(region.name) || regionCode,
        shopImageUrl: str(region.shopImageUrl),
        packages,
      };
    }),
  );

  return {
    success: true,
    msisdn,
    operator: operator.key,
    operatorName: operator.name,
    regions: regions.filter((region): region is RoamingRegion => region !== null && region.packages.length > 0),
  };
};

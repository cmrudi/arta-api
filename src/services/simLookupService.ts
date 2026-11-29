import {
  getRegionByCode,
  getSimInventoryByIccid,
  querySimCardsByIccid,
  scanAllProductMappingsPaginated,
} from '../lib/dynamoDb';

const MONTNETS_PROVIDER = 'montnets';

export type SimRegionOption = {
  regionCode: string;
  name: string;
  shopImageUrl: string;
  /** Cheapest package price in thousand rupiah, e.g. 29 = Rp 29.000. */
  startingPrice: number;
  packageCount: number;
};

export type SimLookupResult =
  // Sold card: the shop opens /sim/:SimId (balance + top-ups).
  | { success: true; status: 'ACTIVE'; iccid: string; simId: string }
  // In stock but never activated: no package yet; these regions can be added.
  | { success: true; status: 'NO_PLAN'; iccid: string; provider: string; regions: SimRegionOption[] }
  | { success: false; reason: 'INVALID_ICCID' | 'ICCID_NOT_FOUND'; message: string };

// An ICCID is 18-20 digits and starts with the 89 telecom industry prefix.
const ICCID_PATTERN = /^89\d{16,18}$/;

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value));

/**
 * Regions a Montnets SIM card can get a package for: regions (enabled) that
 * have enabled, top-up-enabled Montnets products. Test products are left out.
 */
const listMontnetsRegions = async (): Promise<SimRegionOption[]> => {
  const products: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const page = await scanAllProductMappingsPaginated(lastKey);
    products.push(...(page.Items || []));
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);

  const byRegion = new Map<string, number[]>();

  for (const product of products) {
    const code = str(product.code).toLowerCase();

    if (
      str(product.provider).toLowerCase() !== MONTNETS_PROVIDER
      || product.enabled !== true
      || product.topupEnabled !== true
      || code.includes('test')
    ) {
      continue;
    }

    const regionCode = str(product.regionCode);
    const price = Number(product.price);

    if (!regionCode) continue;
    byRegion.set(regionCode, [...(byRegion.get(regionCode) || []), ...(Number.isFinite(price) ? [price] : [])]);
  }

  const regions = await Promise.all(
    [...byRegion.entries()].map(async ([regionCode, prices]) => {
      const region = (await getRegionByCode(regionCode)).Item;

      if (!region || region.enabled !== true) return null;

      return {
        regionCode,
        name: str(region.name) || regionCode,
        shopImageUrl: str(region.shopImageUrl),
        startingPrice: prices.length ? Math.min(...prices) : 0,
        packageCount: prices.length,
      };
    }),
  );

  return regions
    .filter((region): region is SimRegionOption => region !== null)
    .sort((a, b) => a.startingPrice - b.startingPrice || a.name.localeCompare(b.name));
};

/**
 * Public lookup for the shop's /simcard/:iccid page (no email or order data):
 * 1. In SIMCards: the card was sold, return its SimId (oldest row if shared).
 * 2. Else in SIMCardInventory as a Montnets card: no package yet, return the
 *    regions it can get a package for.
 * 3. Otherwise not found.
 */
export const findSimIdByIccid = async (rawIccid: string): Promise<SimLookupResult> => {
  const iccid = rawIccid.replace(/[\s-]/g, '');

  if (!ICCID_PATTERN.test(iccid)) {
    return { success: false, reason: 'INVALID_ICCID', message: 'iccid must be 18-20 digits starting with 89' };
  }

  const rows = ((await querySimCardsByIccid(iccid)).Items || []).filter((row) => row.SimId);

  if (rows.length > 0) {
    const original = [...rows].sort((a, b) => str(a.createdAt).localeCompare(str(b.createdAt)))[0];

    return { success: true, status: 'ACTIVE', iccid, simId: str(original.SimId) };
  }

  const inventory = (await getSimInventoryByIccid(iccid)).Item;
  const provider = str(inventory?.provider).toLowerCase();

  if (inventory && provider === MONTNETS_PROVIDER) {
    return { success: true, status: 'NO_PLAN', iccid, provider, regions: await listMontnetsRegions() };
  }

  return { success: false, reason: 'ICCID_NOT_FOUND', message: 'ICCID not found' };
};

import { GetCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

import { dynamoDocClient } from '../lib/dynamo';

// The signed-in customer's eSIM list for the shop (/esims, profile counts, "install
// on this phone"). Same items as the old POST /v1/esims (Lambda getEsimByUser),
// but found by the customer's Arta userId instead of an email sent in the body:
//   SIMCards userId-index    eSIMs they bought (stamped with their userId)
//   SIMCards email-index     eSIMs they bought that are not stamped yet (verified email only)
//   SIMCards recipient-index eSIMs shared with them (recipients are still kept by email)

const SIM_CARDS = 'SIMCards';
const REGION = 'Region';

type SimRow = Record<string, unknown> & { SimId?: string };

export type MyEsim = {
  iccid: unknown;
  status: unknown;
  label: unknown;
  createdAt: unknown;
  firstRegion: Record<string, unknown> | null;
  archive: unknown;
  SimId: unknown;
  simType: unknown;
};

const queryAll = async (indexName: string, key: string, value: string): Promise<SimRow[]> => {
  const items: SimRow[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;

  do {
    const res = await dynamoDocClient.send(
      new QueryCommand({
        TableName: SIM_CARDS,
        IndexName: indexName,
        KeyConditionExpression: '#k = :v',
        ExpressionAttributeNames: { '#k': key },
        ExpressionAttributeValues: { ':v': value },
        ExclusiveStartKey,
      }),
    );

    items.push(...((res.Items || []) as SimRow[]));
    ExclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (ExclusiveStartKey);

  return items;
};

// Region is small and rarely changes: one paged scan per instance, refreshed every 5 min.
const REGION_TTL_MS = 5 * 60 * 1000;
let regions: Map<string, Record<string, unknown>> | null = null;
let regionsAt = 0;
let regionsLoading: Promise<Map<string, Record<string, unknown>>> | null = null;

const loadRegions = async (): Promise<Map<string, Record<string, unknown>>> => {
  const map = new Map<string, Record<string, unknown>>();
  let ExclusiveStartKey: Record<string, unknown> | undefined;

  do {
    const res = await dynamoDocClient.send(new ScanCommand({ TableName: REGION, ExclusiveStartKey }));

    for (const item of res.Items || []) map.set(String(item.regionCode), item);
    ExclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (ExclusiveStartKey);

  return map;
};

const regionMap = async (): Promise<Map<string, Record<string, unknown>>> => {
  if (regions && Date.now() - regionsAt < REGION_TTL_MS) return regions;

  if (!regionsLoading) {
    regionsLoading = loadRegions()
      .then((m) => {
        regions = m;
        regionsAt = Date.now();

        return m;
      })
      .catch((e) => {
        console.error('Region scan failed', e);

        // Keep the previous copy if any; otherwise per-region lookups below.
        if (!regions) regions = new Map();
        regionsAt = Date.now();

        return regions;
      })
      .finally(() => {
        regionsLoading = null;
      });
  }

  return regionsLoading;
};

const regionDetail = async (code: unknown): Promise<Record<string, unknown> | null> => {
  if (typeof code !== 'string' || !code) return null;

  const map = await regionMap();
  const hit = map.get(code);

  if (hit) return hit;

  const res = await dynamoDocClient.send(new GetCommand({ TableName: REGION, Key: { regionCode: code } }));

  if (res.Item) map.set(code, res.Item);

  return (res.Item as Record<string, unknown>) || null;
};

export const listMyEsims = async (userId: string | undefined, email: string | undefined): Promise<MyEsim[]> => {
  const [byUser, byEmail, shared] = await Promise.all([
    userId ? queryAll('userId-index', 'userId', userId) : Promise.resolve([]),
    email ? queryAll('email-index', 'email', email) : Promise.resolve([]),
    email ? queryAll('recipient-index', 'recipient', email) : Promise.resolve([]),
  ]);

  // One entry per SIM, whichever index found it.
  const bySimId = new Map<string, SimRow>();

  for (const row of [...byUser, ...byEmail, ...shared]) {
    const id = String(row.SimId ?? '');

    if (id && !bySimId.has(id)) bySimId.set(id, row);
  }

  return Promise.all(
    [...bySimId.values()].map(async (item) => ({
      iccid: item.iccid,
      status: item.status,
      label: item.label,
      createdAt: item.createdAt,
      firstRegion: await regionDetail(item.firstRegion),
      archive: item.archive,
      SimId: item.SimId,
      simType: item.simType,
    })),
  );
};

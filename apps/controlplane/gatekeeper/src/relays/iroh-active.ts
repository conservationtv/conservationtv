import { z } from 'zod';
import type { Queryable as Database } from '../db/client.ts';
import { irohActiveRelay } from '../db/schema.ts';
import type { IrohRelay } from '../env/config.ts';
import { useEnvironment } from '../env/env.ts';

// Which Iroh relay is in use. Iroh relays are independent: two endpoints find each other only on the same one, so
// every endpoint is given one URL (`IROH_RELAY_URL`), whose hostname resolves to the relay in use. The others stand
// by. The scheduled run asks the one in use whether it answers; when it does not, twice running, the name's A record
// is rewritten to the first other relay that does, and that one is in use from then on. An endpoint whose relay
// connection dropped resolves the name again as it retries, and lands there by itself.
//
// Nothing moves back when the first recovers: endpoints stay connected to the relay they are on, so pointing the name
// elsewhere would put new endpoints apart from them. For the same reason only the relay in use admits endpoints
// (src/relays/iroh.ts): one that reaches another relay by an old address is refused there, and retries.

/** The one row's key. */
const ROW = 'active';

/** How long a relay has to answer, and how long before it is asked again after not answering. */
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_AGAIN_MS = 5_000;

/** How long Cloudflare's API has to answer. */
const DNS_TIMEOUT_MS = 10_000;

/** The relay in use: the one recorded, while it is still configured, otherwise the first. None with none configured. */
export async function activeIrohRelay(db: Database): Promise<IrohRelay | undefined> {
  const relays = useEnvironment().variables.IROH_RELAYS;
  const [row] = await db.select({ node: irohActiveRelay.node }).from(irohActiveRelay).limit(1);
  return relays.find(relay => relay.node === row?.node) ?? relays[0];
}

/**
 * Whether `relay` answers: its own listener, with anything short of a server error. A Worker's `fetch` of an address
 * nothing listens on does not throw: Cloudflare answers for it with a 52x, which is the relay not answering.
 */
async function answers(relay: IrohRelay): Promise<boolean> {
  try {
    const response = await fetch(relay.url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return response.status < 500;
  } catch {
    return false;
  }
}

/** What Cloudflare answers a listing of DNS records with, as far as it is read. */
const RecordsSchema = z.object({
  success: z.literal(true),
  result: z.array(z.object({ id: z.string(), content: z.string() }))
});
type Records = z.output<typeof RecordsSchema>;

/** What Cloudflare answers a change with, as far as it is read. */
const ChangedSchema = z.object({ success: z.literal(true) });
type Changed = z.output<typeof ChangedSchema>;

/** Asks Cloudflare's API, and reads its answer as `schema`: throws for a refusal, or an answer that isn't one. */
async function cloudflare<Schema extends z.ZodType>(token: string, path: string, schema: Schema, init?: RequestInit) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(DNS_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`Cloudflare answered ${String(response.status)}`);
  return schema.parse(await response.json());
}

/**
 * Points the relays' shared name at `relay`, and says whether that changed it. Throws when it cannot, or the stack
 * gave no record or token to.
 */
async function pointNameAt(relay: IrohRelay): Promise<boolean> {
  const { IROH_DNS_ZONE_ID: zone, IROH_DNS_NAME: name, CLOUDFLARE_DNS_TOKEN: token } = useEnvironment().variables;
  if (zone === undefined || name === undefined || token === undefined) {
    throw new Error('No DNS record or token is configured to move the Iroh relay name with');
  }
  const query = new URLSearchParams({ type: 'A', name });
  const listed: Records = await cloudflare(token, `zones/${zone}/dns_records?${query.toString()}`, RecordsSchema);
  const [record] = listed.result;
  if (record === undefined) throw new Error(`${name} has no A record`);
  if (record.content === relay.address) return false;
  const body = JSON.stringify({ content: relay.address });
  const changed: Changed = await cloudflare(token, `zones/${zone}/dns_records/${record.id}`, ChangedSchema, {
    method: 'PATCH',
    body
  });
  return changed.success;
}

/**
 * Put the name back on the relay in use, where it points elsewhere: the stack sets the record once and then leaves
 * it, so sites reordered or removed would otherwise leave the name on a relay that admits nobody.
 */
async function keepNameOn(active: IrohRelay): Promise<void> {
  try {
    if (await pointNameAt(active))
      console.warn(JSON.stringify({ event: 'iroh_relay_name_corrected', to: active.node }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'iroh_relay_name_unchecked', error: String(error) }));
  }
}

/**
 * Keep the relays' shared name on a relay that answers: when the one in use has not answered twice running, move the
 * name to the first other that does, and record it as the one in use. Run by the scheduled handler. With fewer than
 * two relays there is nowhere to move; with none answering, nothing moves.
 */
export async function keepIrohRelayAnswering(): Promise<void> {
  const environment = useEnvironment();
  const relays = environment.variables.IROH_RELAYS;
  if (relays.length < 2) return;
  const db = await environment.database();
  const active = await activeIrohRelay(db);
  if (active === undefined) return;
  if (await answers(active)) return keepNameOn(active);
  await new Promise(resolve => setTimeout(resolve, PROBE_AGAIN_MS));
  if (await answers(active)) return;
  for (const relay of relays) {
    // The first other relay that answers takes over: the name first, so nothing is admitted where it does not point.
    if (relay.node === active.node || !(await answers(relay))) continue;
    try {
      await pointNameAt(relay);
    } catch (error) {
      console.error(JSON.stringify({ event: 'iroh_relay_not_moved', from: active.node, error: String(error) }));
      return;
    }
    const since = new Date(environment.clock());
    await db
      .insert(irohActiveRelay)
      .values({ id: ROW, node: relay.node, since })
      .onConflictDoUpdate({ target: irohActiveRelay.id, set: { node: relay.node, since } });
    console.warn(JSON.stringify({ event: 'iroh_relay_moved', from: active.node, to: relay.node }));
    return;
  }
  console.error(JSON.stringify({ event: 'iroh_relays_unanswering', active: active.node }));
}

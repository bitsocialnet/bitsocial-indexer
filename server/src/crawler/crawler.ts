/**
 * The crawl loop. Resolves the configured community list, schedules each one,
 * and indexes due communities through the PKC client.
 *
 * Empty by default: if the operator has configured nothing, this stays idle and
 * the indexer serves an empty index — the dev decides what to index.
 */
import { config, hasConfiguredCommunities } from '../config.js';
import {
  applyNsfwSignals,
  insertComments,
  setDirectorySafeForWork,
  upsertCommunity,
  type CommentInput,
} from '../db/index.js';
import { getPkcClient, resetPkcClient, type PkcClient } from '../pkc/client.js';
import { dequeue, due, enqueue, markFailed, markRunning, markSuccess, queued, reclaimAbandoned } from './queue.js';

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * Reject if `promise` has not settled within `ms`. The PKC calls a crawl pass
 * makes have no bound of their own; one that never settles would otherwise hold
 * its queue lease and block every community behind it in the pass.
 */
export class CrawlTimeoutError extends Error {}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CrawlTimeoutError(`${label} exceeded ${ms}ms`)), ms);
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/** Run every item with a fixed worker pool, preserving a hard concurrency cap. */
export async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const limit = Math.max(1, Math.min(items.length, Math.floor(concurrency) || 1));
  let next = 0;

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const item = items[next++]!;
        await worker(item);
      }
    }),
  );
}

/**
 * Merge inline COMMUNITIES with an optional external COMMUNITIES_SOURCE list.
 * `null` when the source could not be read: an unreadable list must never be
 * mistaken for an empty one, or one failed fetch would unschedule everything.
 */
export async function resolveCommunities(source = config.communitiesSource): Promise<string[] | null> {
  const found = new Set<string>(config.communities);
  if (source) {
    try {
      const entries = await loadSource(source);
      let usable = 0;
      for (const item of entries) {
        const address = parseCommunityEntry(item);
        if (address) {
          found.add(address);
          usable++;
        }
      }
      // A list whose every entry lost its address is a schema change upstream,
      // not an empty list.
      if (entries.length && !usable) throw new Error(`none of its ${entries.length} entries has an address`);
    } catch (err) {
      // One line, not a stack: during an outage this repeats every reload.
      console.error(`[crawler] failed to load COMMUNITIES_SOURCE (${source}): ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
  return [...found];
}

/**
 * Make the crawl schedule match the configured list: schedule what it added,
 * and stop crawling what it dropped (a community a review later blocked, say).
 * A dropped community's archive stays served; taking content down is
 * BLOCKLIST_SOURCE's job. Re-adding it resumes crawling where it left off.
 */
export function syncCommunities(addresses: string[]): { added: string[]; removed: string[] } {
  const wanted = new Set(addresses);
  const scheduled = new Set(queued());
  const added = addresses.filter((address) => !scheduled.has(address));
  const removed = [...scheduled].filter((address) => !wanted.has(address));
  for (const address of added) {
    upsertCommunity({ address, added_at: nowSec() });
    enqueue(address);
  }
  for (const address of removed) dequeue(address);
  return { added, removed };
}

let reloading = false;

/** Re-read COMMUNITIES_SOURCE and apply it. A failed read changes nothing. Exported for tests. */
export async function reloadCommunities(source = config.communitiesSource): Promise<void> {
  if (reloading) return;
  reloading = true;
  try {
    const communities = await resolveCommunities(source);
    if (!communities) return;
    const { added, removed } = syncCommunities(communities);
    const sample = (list: string[]) => list.slice(0, 10).join(', ') + (list.length > 10 ? ', …' : '');
    if (added.length) console.log(`[crawler] COMMUNITIES_SOURCE added ${added.length}: ${sample(added)}`);
    if (removed.length) console.log(`[crawler] COMMUNITIES_SOURCE dropped ${removed.length}, no longer crawled: ${sample(removed)}`);
  } finally {
    reloading = false;
  }
}

/** One entry of a community list: a bare address, or an object carrying one. */
export function parseCommunityEntry(item: unknown): string | null {
  if (typeof item === 'string') return item.trim() || null;
  if (!item || typeof item !== 'object' || !('address' in item)) return null;
  return String((item as { address: unknown }).address).trim() || null;
}

/** Bounds one list fetch, so a source that never answers cannot stall a reload forever. */
const SOURCE_TIMEOUT_MS = 30_000;

class HttpStatusError extends Error {
  status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

/**
 * The source answered that it does not exist (HTTP 404, or no such local file),
 * as opposed to failing to answer.
 */
function isMissingSource(err: unknown): boolean {
  if (err instanceof HttpStatusError) return err.status === 404;
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** A JSON source is either an http(s) URL or a local file path. */
async function loadJson(source: string): Promise<unknown> {
  if (/^https?:\/\//.test(source)) {
    const res = await fetch(source, { signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS) });
    // An error body can be valid JSON; it is still not the list.
    if (!res.ok) throw new HttpStatusError(res.status);
    return res.json();
  }
  const { readFile } = await import('node:fs/promises');
  return JSON.parse(await readFile(source, 'utf8'));
}

/**
 * Address entries of a list file: `["a.bso", …]` or `{ communities|boards: [...] }`.
 * Any other shape throws rather than reading as an empty list.
 */
async function loadSource(source: string): Promise<unknown[]> {
  const data = await loadJson(source);
  if (Array.isArray(data)) return data;
  const o = data as { communities?: unknown; boards?: unknown } | null;
  for (const entries of [o?.communities, o?.boards]) if (Array.isArray(entries)) return entries;
  throw new Error('not a community list: expected an array, or an object with a `communities` or `boards` array');
}

// ── directory-level safeForWork ──────────────────────────────────────────────

/**
 * A community declares `features.safeForWork` itself, but many never do — and a
 * Bitsocial client already knows the answer for those from its directory lists.
 * 5chan states it once per *directory*, in `<prefix>-directories-defaults.json`
 * under `directories.<code>.features.safeForWork`; the per-directory files hold
 * only candidate addresses. So the join is: read the defaults, then read each
 * code's address list and hand every address in it that directory's verdict.
 *
 * The sibling file name is the convention the bitsocialnet/lists repo documents
 * — `5chan-directories/5chan-directories-defaults.json` sits next to
 * `5chan-directories/5chan-<code>-directory.json` — so pointing
 * DIRECTORY_DEFAULTS_SOURCE at the defaults file is enough to reach both.
 */
export interface DirectorySafeForWork {
  address: string;
  safeForWork: boolean;
}

export interface DirectoryRead {
  entries: DirectorySafeForWork[];
  /**
   * False when some directory's address list could not be read. A list the
   * source reports missing (HTTP 404, no such file) counts as read and empty.
   */
  complete: boolean;
}

const DEFAULTS_SUFFIX = '-directories-defaults.json';

/** One address-list fetch per directory code — 5chan currently has 64 of them. */
const DIRECTORY_CONCURRENCY = 8;

/** Where one directory code's address list sits, given the defaults source. */
export function directoryListSource(defaultsSource: string, code: string): string | null {
  const cut = defaultsSource.lastIndexOf('/') + 1;
  const base = defaultsSource.slice(cut);
  if (!base.endsWith(DEFAULTS_SUFFIX)) return null;
  return `${defaultsSource.slice(0, cut)}${base.slice(0, -DEFAULTS_SUFFIX.length)}-${code}-directory.json`;
}

/** Read `directories.<code>.features.safeForWork` out of a defaults file. */
export function parseDirectoryDefaults(data: unknown): Map<string, boolean> {
  const found = new Map<string, boolean>();
  const directories = (data as { directories?: unknown } | null)?.directories;
  if (!directories || typeof directories !== 'object') return found;
  for (const [code, entry] of Object.entries(directories as Record<string, unknown>)) {
    const safeForWork = (entry as { features?: { safeForWork?: unknown } } | null)?.features?.safeForWork;
    // Only a real boolean is a verdict — exactly how 5chan reads this field.
    // A directory that states nothing leaves its addresses to inference.
    if (typeof safeForWork === 'boolean') found.set(code, safeForWork);
  }
  return found;
}

/**
 * Join DIRECTORY_DEFAULTS_SOURCE's per-code verdicts onto community addresses.
 * `null` when the defaults file could not be read: like an unreadable
 * COMMUNITIES_SOURCE, that is no answer, not an empty directory.
 */
export async function resolveDirectorySafeForWork(
  source = config.directoryDefaultsSource,
): Promise<DirectoryRead | null> {
  if (!source) return { entries: [], complete: true };
  let defaults: Map<string, boolean>;
  try {
    defaults = parseDirectoryDefaults(await loadJson(source));
  } catch (err) {
    // One line, not a stack: during an outage this repeats on every retry.
    console.error(`[crawler] failed to load DIRECTORY_DEFAULTS_SOURCE (${source}): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }

  const entries: DirectorySafeForWork[] = [];
  let complete = true;
  await runWithConcurrency([...defaults], DIRECTORY_CONCURRENCY, async ([code, safeForWork]) => {
    const listSource = directoryListSource(source, code);
    if (!listSource) {
      complete = false;
      return;
    }
    try {
      for (const item of await loadSource(listSource)) {
        const address = parseCommunityEntry(item);
        if (address) entries.push({ address, safeForWork });
      }
    } catch (err) {
      // One unreachable directory file must not cost the others their verdict.
      console.error(`[crawler] directory ${code}: ${err instanceof Error ? err.message : String(err)}`);
      // A list the source says does not exist is an answer: that directory
      // names no address. Only a list that could not be read leaves the read
      // incomplete; waiting for one that does not exist would stop every
      // stored NSFW flag from being lowered, for good.
      if (!isMissingSource(err)) complete = false;
    }
  });
  return { entries, complete };
}

let reloadingDirectory = false;

/**
 * Read DIRECTORY_DEFAULTS_SOURCE and apply it. Resolves true once every list
 * was read. A failed read changes nothing, so the verdicts already applied (or,
 * at startup, the ones stored last run) stand. Exported for tests.
 */
export async function reloadDirectory(source = config.directoryDefaultsSource): Promise<boolean> {
  if (reloadingDirectory) return false;
  const run = generation;
  reloadingDirectory = true;
  try {
    const directory = await resolveDirectorySafeForWork(source);
    if (!directory || run !== generation) return false;
    if (directory.entries.length) {
      console.log(`[crawler] ${directory.entries.length} addresses carry a directory safeForWork verdict`);
    }
    setDirectorySafeForWork(directory.entries, directory.complete);
    return directory.complete;
  } catch (err) {
    console.error('[crawler] failed to apply directory verdicts:', err);
    return false;
  } finally {
    reloadingDirectory = false;
  }
}

// ── mapping: pkc-js comment → CommentInput ───────────────────────────────────

function safeJson(value: unknown): string | null {
  if (value == null) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Map a pkc-js page comment to a row. Moderation flags may live flattened on
 * the comment itself and/or on its CommentUpdate (`raw.commentUpdate`); an
 * author delete additionally hides under the update's `edit`. Exported for tests.
 */
export function mapComment(c: any, communityAddress: string, seenAt = nowSec()): CommentInput | null {
  if (!c?.cid) return null;
  const update = c.raw?.commentUpdate ?? {};
  const archived = c.archived ?? update.archived;
  return {
    cid: c.cid,
    // Group by the address the operator configured, not a legacy address
    // embedded in the signed publication. A canonical `.bso` directory may
    // resolve publications originally signed for its old `.eth` alias.
    community_address: communityAddress,
    post_cid: c.postCid ?? c.cid,
    parent_cid: c.parentCid ?? null,
    depth: typeof c.depth === 'number' ? c.depth : c.parentCid ? 1 : 0,
    timestamp: typeof c.timestamp === 'number' ? c.timestamp : nowSec(),
    author_address: c.author?.address ?? null,
    author_name: c.author?.displayName ?? null,
    title: c.title ?? null,
    content: c.content ?? null,
    link: c.link ?? null,
    thumbnail_url: c.thumbnailUrl ?? null,
    upvote_count: c.upvoteCount ?? 0,
    downvote_count: c.downvoteCount ?? 0,
    reply_count: c.replyCount ?? 0,
    raw: safeJson(c.raw ?? null),
    first_seen_at: seenAt,
    last_seen_at: seenAt,
    pending_approval: Boolean(c.pendingApproval ?? update.pendingApproval),
    removed: Boolean(c.removed ?? update.removed),
    deleted: Boolean(c.deleted ?? c.edit?.deleted ?? update.edit?.deleted),
    mod_reason: c.reason ?? update.reason ?? c.edit?.reason ?? update.edit?.reason ?? null,
    // Explicit false reverses moderation; an omitted flag is unknown.
    upstream_archived: typeof archived === 'boolean' ? archived : undefined,
    // pkc-js resolves nsfw as commentUpdate.nsfw → commentUpdate.edit.nsfw →
    // comment.nsfw and flattens the winner onto the page comment, so the flat
    // value is authoritative when present; the rest covers other shapes.
    nsfw: Boolean(c.nsfw ?? update.nsfw ?? update.edit?.nsfw ?? c.edit?.nsfw),
  };
}

/**
 * Walk a pkc-js Pages object (community `.posts` or a comment's `.replies`):
 * take the preloaded page, then follow `nextCid` via `getPage`, bounded by
 * `maxPages`. Dedupes against `seen`.
 */
const ALL_TIME_SORTS = ['new', 'hot', 'active', 'topAll'];

export async function collectFromPages(
  pagesObj: any,
  maxPages: number,
  seen: Set<string>,
): Promise<{ comments: any[]; complete: boolean }> {
  const result: any[] = [];
  const incomplete = () => ({ comments: result, complete: false });
  if (!pagesObj || maxPages < 1) return incomplete();
  // Consider both surfaces before choosing: preloaded hot must not mask a new
  // chain available by CID. Time-filtered/unknown sorts cannot prove absence.
  const sorts = [...new Set([...Object.keys(pagesObj.pages ?? {}), ...Object.keys(pagesObj.pageCids ?? {})])];
  const sort = ALL_TIME_SORTS.find((key) => sorts.includes(key)) ?? sorts[0];
  if (!sort) return incomplete();
  let page = sort ? pagesObj.pages?.[sort] : undefined;
  if (!page) {
    const cid = pagesObj.pageCids?.[sort];
    if (cid && typeof pagesObj.getPage === 'function') page = await pagesObj.getPage({ cid });
  }

  let pages = 0;
  while (page && pages < maxPages) {
    if (!Array.isArray(page.comments)) return incomplete();
    for (const c of page.comments) {
      if (typeof c?.cid !== 'string' || !c.cid) return incomplete();
      if (c?.cid && !seen.has(c.cid)) {
        seen.add(c.cid);
        result.push(c);
      }
    }
    pages++;
    const next = page.nextCid;
    if (next == null) return { comments: result, complete: ALL_TIME_SORTS.includes(sort) };
    // Do not fetch a page that the configured bound prevents us from reading.
    if (pages >= maxPages || typeof next !== 'string' || !next || typeof pagesObj.getPage !== 'function') break;
    page = await pagesObj.getPage({ cid: next });
  }
  return incomplete();
}

/** PKC's verified community record omits posts only when no visible OP remains. */
function isResolvedEmptyCommunity(community: any): boolean {
  const record = community?.raw?.communityIpfs;
  return Boolean(
    record && typeof record === 'object' && !Array.isArray(record)
    && typeof record.updatedAt === 'number' && record.signature && typeof record.signature === 'object'
    && !('posts' in record)
    && Object.keys(community?.posts?.pages ?? {}).length === 0
    && Object.keys(community?.posts?.pageCids ?? {}).length === 0,
  );
}

/** Map a post and recurse into its reply tree, bounded by reply depth. */
async function collectThread(comment: any, address: string, out: CommentInput[], seen: Set<string>, depth: number, seenAt: number): Promise<void> {
  const mapped = mapComment(comment, address, seenAt);
  if (mapped) out.push(mapped);
  if (depth >= config.crawlMaxReplyDepth) return;
  const replies = await collectFromPages(comment?.replies, config.crawlMaxPages, seen);
  for (const reply of replies.comments) await collectThread(reply, address, out, seen, depth + 1, seenAt);
}

/**
 * Fetch a community's posts (+ reply threads) via PKC and upsert them.
 *
 * Everything collected in one pass is stamped with the same `crawledAt`, which
 * also becomes `last_indexed_at`. Only an exhausted all-time post chain advances
 * `last_complete_posts_crawl_at`: bounded/filtered crawls cannot prove absence.
 */
async function indexCommunity(address: string, client: Promise<PkcClient>): Promise<number> {
  const deadline = Date.now() + config.crawlTimeoutMs;
  const pkc = await client;
  const community: any = await pkc.getCommunity(address);
  const crawledAt = nowSec();

  const out: CommentInput[] = [];
  const seen = new Set<string>();
  const posts = await collectFromPages(community?.posts, config.crawlMaxPages, seen);
  for (const post of posts.comments) await collectThread(post, address, out, seen, 0, crawledAt);
  const complete = (posts.complete && posts.comments.every((post) => (post.depth ?? 0) === 0 && !post.parentCid))
    || isResolvedEmptyCommunity(community);

  // withTimeout cannot cancel an RPC promise. A response arriving after its
  // lease failed must not write late observations or certify a complete crawl.
  if (Date.now() >= deadline) throw new CrawlTimeoutError(`${address} crawl exceeded ${config.crawlTimeoutMs}ms`);
  const inserted = insertComments(out);
  upsertCommunity({
    address,
    title: community?.title ?? null,
    description: community?.description ?? null,
    last_indexed_at: crawledAt,
    ...(complete ? { last_complete_posts_crawl_at: crawledAt } : {}),
    // The owner's own declaration, and the strongest signal after an operator
    // override. Written only when the community actually resolved, so a failed
    // lookup cannot erase the last one; `null` here is a real observation —
    // this owner has set no `safeForWork` — not a missing value.
    ...(community ? { safe_for_work: readSafeForWork(community) } : {}),
  });
  // Newly indexed comments can change the inferred signal, so re-resolve the
  // NSFW verdict for every community this pass could have affected.
  applyNsfwSignals();
  return inserted;
}

/** `community.features.safeForWork` as the three-state flag the protocol defines. */
export function readSafeForWork(community: any): number | null {
  const safeForWork = community?.features?.safeForWork;
  // Only a real boolean is a declaration: pkc-js types the field
  // `z.boolean().optional()` with no default, so anything else means unset.
  return typeof safeForWork === 'boolean' ? Number(safeForWork) : null;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

let ticking = false;

/**
 * pkc-js keeps what a crawl loaded — community instances, their pages and the
 * verification caches behind them — for the life of the PKC instance, and none
 * of it is reachable from anything the crawler holds, so it cannot be released
 * piecemeal. Measured against a 700-comment board, every crawl of it retained
 * about 2 MB; on a 68-board instance refreshing every few seconds that reached
 * the V8 heap cap, and an abort, every eight minutes. `destroy()` is the one
 * thing that frees it, so a pass that used the client retires it on the way
 * out and the next pass reconnects (a local WebSocket: a few hundred ms).
 *
 * Bounded so a daemon that will not close the socket cannot stall the loop.
 * The cache is already cleared by then, so a late teardown only orphans the
 * old client; it never touches the replacement.
 */
const PKC_RECYCLE_TIMEOUT_MS = 10_000;

async function recyclePkcClient(): Promise<void> {
  try {
    await withTimeout(resetPkcClient({ quiet: true }), PKC_RECYCLE_TIMEOUT_MS, 'PKC client recycle');
  } catch (err) {
    console.error(`[crawler] ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One crawl pass over every due community. Exported for tests. */
export async function tick(): Promise<void> {
  // A pass slower than the interval must not run alongside the next one: the
  // two would compete for the same due rows.
  if (ticking) return;
  ticking = true;
  // Every row this pass settles comes due one interval after the pass began,
  // when the interval timer fires next. Counted from each crawl's end instead,
  // a row came due a few seconds after that tick, waited for the one after it,
  // and was refreshed every other interval. One second short of a full
  // interval absorbs the drift between the timer's clock and Date.now().
  const nextRunAt = nowSec() + Math.floor(config.crawlIntervalMs / 1000) - 1;
  let crawled = 0;
  try {
    await runWithConcurrency(due(), config.crawlConcurrency, async (row) => {
      const { community_address: address } = row;
      // A reload may have dropped it after due() built this batch.
      if (!markRunning(address)) return;
      crawled++;
      // Held so a timeout retires the client this crawl ran on, never a
      // replacement that a peer's earlier timeout led another crawl to open.
      const client = getPkcClient();
      try {
        const n = await withTimeout(indexCommunity(address, client), config.crawlTimeoutMs, `${address} crawl`);
        markSuccess(address, nextRunAt);
        if (n) console.log(`[crawler] ${address}: indexed ${n} new comments`);
      } catch (err) {
        if (err instanceof CrawlTimeoutError) {
          // A hung RPC promise cannot be cancelled directly. Retiring its
          // transport rejects the orphan and gives subsequent work a new one.
          void resetPkcClient({ client });
        }
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[crawler] ${address}: ${message}`);
        markFailed(address, message, nextRunAt);
      }
    });
  } finally {
    // Only a pass that crawled something has anything to release; recycling
    // after an idle pass would be reconnect churn for nothing.
    if (crawled) await recyclePkcClient();
    ticking = false;
  }
}

let timer: NodeJS.Timeout | undefined;
let reloadTimer: NodeJS.Timeout | undefined;
let directoryTimer: NodeJS.Timeout | undefined;
let generation = 0;

/**
 * Read DIRECTORY_DEFAULTS_SOURCE, then retry on the reload interval until a
 * read reaches every list.
 */
async function startDirectory(run: number): Promise<void> {
  if ((await reloadDirectory()) || run !== generation) return;
  const retry = setInterval(() => {
    void reloadDirectory().then((complete) => {
      if (complete) clearInterval(retry);
    });
  }, config.communitiesReloadMs);
  directoryTimer = retry;
  console.log(`[crawler] retrying DIRECTORY_DEFAULTS_SOURCE every ${config.communitiesReloadMs}ms until it is read`);
}

export async function startCrawler(): Promise<void> {
  const run = generation;
  if (!hasConfiguredCommunities()) {
    console.log('[crawler] idle — no communities configured (COMMUNITIES / COMMUNITIES_SOURCE empty).');
    // The archive is still served, and no stored NSFW flag is lowered until
    // the directory has been read (see applyNsfwSignals).
    if (config.directoryDefaultsSource) await startDirectory(run);
    return;
  }
  // An unreadable source still schedules the inline list and keeps the last
  // schedule; the reload timer below retries it.
  const communities = await resolveCommunities();
  if (run !== generation) return;
  const scheduled = communities ?? config.communities;
  console.log(`[crawler] scheduling ${scheduled.length} communities`);
  for (const address of scheduled) {
    upsertCommunity({ address, added_at: nowSec() });
    enqueue(address);
  }
  if (communities) {
    const { removed } = syncCommunities(communities);
    if (removed.length) console.log(`[crawler] ${removed.length} communities left the list and are no longer crawled`);
  }
  // The directory verdicts outrank inference, so apply them before the first
  // pass rather than after it.
  await startDirectory(run);
  if (run !== generation) return;
  const reclaimed = reclaimAbandoned();
  if (reclaimed) console.log(`[crawler] reclaimed ${reclaimed} crawl leases abandoned by a previous run`);
  console.log(
    `[crawler] refresh target ${config.crawlIntervalMs}ms, concurrency ${config.crawlConcurrency}, timeout ${config.crawlTimeoutMs}ms`,
  );
  if (config.communitiesSource) {
    reloadTimer = setInterval(() => void reloadCommunities(), config.communitiesReloadMs);
    console.log(`[crawler] re-reading COMMUNITIES_SOURCE every ${config.communitiesReloadMs}ms`);
  }
  await tick();
  if (run !== generation) return;
  timer = setInterval(() => void tick(), config.crawlIntervalMs);
}

export function stopCrawler(): void {
  generation++;
  if (timer) clearInterval(timer);
  if (reloadTimer) clearInterval(reloadTimer);
  if (directoryTimer) clearInterval(directoryTimer);
}

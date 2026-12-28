import Database from 'better-sqlite3';
import { CID } from 'multiformats/cid';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const here = dirname(fileURLToPath(import.meta.url));

export interface Community {
  address: string;
  title: string | null;
  description: string | null;
  added_at: number;
  last_indexed_at: number | null;
  /** Latest successful, exhaustive crawl of an all-time top-level post chain. */
  last_complete_posts_crawl_at: number | null;
  /**
   * The community's own `features.safeForWork`, as the last crawl saw it.
   * Three-state, like the protocol field: 1 = declared safe for work,
   * 0 = declared NSFW, NULL = the owner never declared either way.
   */
  safe_for_work: number | null;
  /** Resolved NSFW flag — see resolveNsfw / applyNsfwSignals below. */
  nsfw: number;
}

export interface Comment {
  cid: string;
  community_address: string;
  post_cid: string;
  parent_cid: string | null;
  depth: number;
  timestamp: number;
  author_address: string | null;
  author_name: string | null;
  title: string | null;
  content: string | null;
  link: string | null;
  thumbnail_url: string | null;
  upvote_count: number;
  downvote_count: number;
  reply_count: number;
  raw: string | null;
  indexed_at: number;
  removed_at: number | null;
  first_seen_at: number | null;
  last_seen_at: number | null;
  pending_approval: number;
  removed: number;
  deleted: number;
  mod_reason: string | null;
  upstream_archived: number;
  nsfw: number;
  takedown: number;
  takedown_reason: string | null;
}

/** A comment as served by the API: archive/tombstone state made explicit. */
export interface ServedComment extends Comment {
  /** 1 when the thread is no longer live upstream (explicit flag or fell out of the crawl). */
  archived: number;
}

export type Sort = 'new' | 'old' | 'top' | 'replies';
export type TimeRange = 'hour' | 'day' | 'week' | 'month' | 'year' | 'all';
export type SearchStatus = 'active' | 'archived' | 'all';

export interface ListOpts {
  community?: string;
  sort?: Sort;
  time?: TimeRange;
  page?: number;
  limit?: number;
  includeReplies?: boolean;
  /**
   * NSFW filter. `false` drops results that are NSFW — the comment carries the
   * protocol flag, or its community does. `true`/undefined filters nothing, so
   * listings and the sitemap keep their existing behaviour; only /api/search
   * opts in, and it defaults to excluding.
   */
  nsfw?: boolean;
}

/** `self:yes` (text posts only) / `self:no` (link posts only). */
export type SelfFilter = 'yes' | 'no';

/**
 * The old.reddit-style advanced filters `/api/search` accepts alongside `q`.
 * Every one is optional and they AND together — with each other and with
 * `q`/`community`/`time`/`nsfw` — so a query only ever narrows as filters are
 * added. They are search-only: `/api/posts` and the sitemap never pass them.
 */
export interface SearchFilters {
  /**
   * `author:lena.bso` — an exact, case-insensitive match against EITHER the
   * author's address or their display name, because a user may type either and
   * neither can be derived from the other. Exact rather than prefix/substring
   * on purpose: an author is an identity, so `author:lena` must not quietly
   * widen to `lena-imposter.bso`. (old.reddit's `author:` is exact too.)
   */
  author?: string;
  /**
   * `site:example.com` — the link's *host*, parsed, never a substring of the
   * whole URL, or `site:example.com` would also match
   * `https://evil.com/?r=example.com`. Subdomains count: it matches
   * `www.example.com` and `sub.example.com` as well, since `www.` is the most
   * common stored form and people mean "posts linking to that site", not "to
   * that exact hostname". Use `url` when you want the narrower thing.
   */
  site?: string;
  /**
   * `url:ink-study` — a case-insensitive substring of the whole link. Kept
   * distinct from `site`: this is how a path, slug or query fragment is found.
   */
  url?: string;
  /**
   * `selftext:tokenizer` — words in the post body. Routed through the FTS index
   * (its `content` column) rather than a LIKE over `comments.content`: same
   * word-prefix semantics as `q`, and it keeps a body-only search an index seek
   * instead of a scan of the whole archive.
   */
  selftext?: string;
  /**
   * `self:yes` / `self:no`. Three-state: absent means "no opinion" and filters
   * nothing. A boolean with a default would make an absent parameter silently
   * drop every link post.
   */
  self?: SelfFilter;
}

const TIME_WINDOW: Record<Exclude<TimeRange, 'all'>, number> = {
  hour: 3_600,
  day: 86_400,
  week: 604_800,
  month: 2_592_000,
  year: 31_536_000,
};

const ORDER_BY: Record<Sort, string> = {
  new: 'c.timestamp DESC',
  old: 'c.timestamp ASC',
  top: '(c.upvote_count - c.downvote_count) DESC, c.timestamp DESC',
  replies: 'c.reply_count DESC, c.timestamp DESC',
};

/**
 * Replies inherit their root post's status: bounded reply crawls say nothing
 * about thread liveness. Absence only counts after an exhaustive all-time OP
 * crawl. Without a stored root, honor only the comment's explicit flag.
 */
const ARCHIVED_SQL = `CASE WHEN COALESCE(root.upstream_archived, c.upstream_archived) = 1
    OR (root.last_seen_at IS NOT NULL AND m.last_complete_posts_crawl_at IS NOT NULL
      AND root.last_seen_at < m.last_complete_posts_crawl_at)
  THEN 1 ELSE 0 END`;

/** `m` is the comment's community row; every query below reads flags off it. */
const JOIN_COMMUNITY = 'LEFT JOIN communities m ON m.address = c.community_address';
const JOIN_ROOT = `LEFT JOIN comments root ON root.cid = CASE WHEN c.depth = 0 THEN c.cid ELSE c.post_cid END
  AND root.depth = 0 AND root.community_address = c.community_address`;

const SERVED_SELECT = `SELECT c.*, ${ARCHIVED_SQL} AS archived
   FROM comments c ${JOIN_COMMUNITY} ${JOIN_ROOT}`;

/** Filter applied to every listing/search: mod-queue content is never served. */
const NOT_PENDING = 'c.pending_approval = 0';
/** Listings and search additionally hide tombstones (they have no content). */
const VISIBLE = `${NOT_PENDING} AND c.removed = 0 AND c.deleted = 0 AND c.takedown = 0`;

/**
 * Opt-in NSFW exclusion. A result is NSFW when the comment itself carries the
 * protocol flag or its community is resolved NSFW. `m` can be absent (a comment
 * whose community row was never created), which counts as not-NSFW.
 */
const NOT_NSFW = 'c.nsfw = 0 AND COALESCE(m.nsfw, 0) = 0';

const nowSec = () => Math.floor(Date.now() / 1000);

let db: Database.Database | undefined;

export function getDb(): Database.Database {
  if (db) return db;
  if (config.dbPath !== ':memory:') mkdirSync(dirname(config.dbPath), { recursive: true });
  db = new Database(config.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  // `site:` searches match a link's parsed host, which SQL cannot work out on
  // its own. Deterministic so SQLite may reuse the value within a statement;
  // deliberately never used in an index, because an index over an app-defined
  // function makes the file unreadable to a connection that never registered it.
  db.function('link_host', { deterministic: true }, (link) => linkHost(link as string | null));
  db.exec(readFileSync(join(here, 'schema.sql'), 'utf8'));
  migrate(db);
  return db;
}

/** Additive migrations for databases created before a column existed in schema.sql. */
function migrate(database: Database.Database): void {
  const added = addColumns(database, 'comments', {
    first_seen_at: 'INTEGER',
    last_seen_at: 'INTEGER',
    pending_approval: 'INTEGER NOT NULL DEFAULT 0',
    removed: 'INTEGER NOT NULL DEFAULT 0',
    deleted: 'INTEGER NOT NULL DEFAULT 0',
    mod_reason: 'TEXT',
    upstream_archived: 'INTEGER NOT NULL DEFAULT 0',
    takedown: 'INTEGER NOT NULL DEFAULT 0',
    takedown_reason: 'TEXT',
  });
  if (added) {
    // Backfill seen-times for rows indexed before the columns existed.
    database.exec('UPDATE comments SET first_seen_at = indexed_at WHERE first_seen_at IS NULL');
    database.exec('UPDATE comments SET last_seen_at = indexed_at WHERE last_seen_at IS NULL');
  }
  // Crawl leases (see crawler/queue.ts). A pre-existing 'running' row has no
  // start time, so it reads as abandoned — which is exactly right: it was
  // claimed by a process that is long gone.
  addColumns(database, 'crawl_queue', { started_at: 'INTEGER' });

  // NSFW tracking. Deliberately its own call: an existing archive gaining only
  // these columns must not re-run the seen-time backfill above. The resolved
  // flags default to 0 (= not NSFW), so every already-indexed row keeps serving
  // exactly as before until a signal says otherwise, while safe_for_work is
  // deliberately nullable-with-no-default: on an archive predating it, every
  // community reads back as "the owner never declared", which is the truth
  // until a crawl observes the feature.
  addColumns(database, 'comments', { nsfw: 'INTEGER NOT NULL DEFAULT 0' });
  addColumns(database, 'communities', {
    nsfw: 'INTEGER NOT NULL DEFAULT 0',
    safe_for_work: 'INTEGER',
    // Older crawls did not establish completeness, so never backfill this
    // from last_indexed_at. NULL keeps unknown posts active until evidence.
    last_complete_posts_crawl_at: 'INTEGER',
  });
  // Partial index: inference only ever asks which communities have a flagged
  // comment, so indexing the flagged rows alone keeps that a seek instead of a
  // scan of the whole archive. Lives here, not in schema.sql, because that file
  // runs before the ALTER above on a pre-existing database.
  database.exec('CREATE INDEX IF NOT EXISTS idx_comments_nsfw ON comments(community_address) WHERE nsfw = 1');
}

/** Add every missing column to `table`. Returns true when it changed anything. */
function addColumns(database: Database.Database, table: string, columns: Record<string, string>): boolean {
  const existing = new Set((database.pragma(`table_info('${table}')`) as { name: string }[]).map((c) => c.name));
  let added = false;
  for (const [name, type] of Object.entries(columns)) {
    if (existing.has(name)) continue;
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    added = true;
  }
  return added;
}

function all<T>(sql: string, params: Record<string, unknown> = {}): T[] {
  const stmt = getDb().prepare(sql);
  return (Object.keys(params).length ? stmt.all(params) : stmt.all()) as T[];
}

function one<T>(sql: string, params: Record<string, unknown> = {}): T | undefined {
  const stmt = getDb().prepare(sql);
  return (Object.keys(params).length ? stmt.get(params) : stmt.get()) as T | undefined;
}

type JsonRecord = Record<string, unknown>;
const isJsonRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A CommentUpdate's preloaded reply pages, reduced to what identifies each
 * reply: its cid, its post number, and its own reply pages, reduced the same
 * way. Everything else (the reply's signed comment with its content, link and
 * author, its other update fields) is dropped.
 */
function replySkeleton(replies: unknown, depth: number): JsonRecord | undefined {
  if (!isJsonRecord(replies) || !isJsonRecord(replies.pages) || depth > 50) return undefined;
  const pages: JsonRecord = {};
  for (const [name, page] of Object.entries(replies.pages)) {
    if (!isJsonRecord(page) || !Array.isArray(page.comments)) continue;
    pages[name] = {
      comments: page.comments.map((reply) => {
        const update = isJsonRecord(reply) && isJsonRecord(reply.commentUpdate) ? reply.commentUpdate : {};
        const kept: JsonRecord = {};
        if (typeof update.cid === 'string') kept.cid = update.cid;
        if (typeof update.number === 'number') kept.number = update.number;
        const nested = replySkeleton(update.replies, depth + 1);
        if (nested) kept.replies = nested;
        return { commentUpdate: kept };
      }),
    };
  }
  return { pages };
}

/**
 * `raw` as served. An OP's (or reply's) CommentUpdate embeds the reply pages
 * the network preloads with it: copies of other comments taken at crawl time.
 * When one of those replies is later removed, deleted or taken down, its own
 * row is redacted but the copy in its parent's `raw` is not, so the pages are
 * reduced to cids and post numbers (see replySkeleton). Each reply is served
 * as its own row anyway. The numbers stay because a redacted reply's number
 * survives only here. This alters the CommentUpdate the community signed, so
 * that signature no longer verifies against a served `raw`; the comment's own
 * signed record is untouched. Unparseable `raw` is not served at all.
 */
function redactRaw(raw: string | null): string | null {
  if (!raw || !raw.includes('"replies"')) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isJsonRecord(parsed)) return null;
  const update = parsed.commentUpdate;
  if (!isJsonRecord(update) || !('replies' in update)) return raw;
  const { replies, ...rest } = update;
  const skeleton = replySkeleton(replies, 0);
  return JSON.stringify({ ...parsed, commentUpdate: skeleton ? { ...rest, replies: skeleton } : rest });
}

/** The columns a tombstone never serves, nulled. */
const TOMBSTONE_REDACTION = {
  title: null,
  content: null,
  link: null,
  thumbnail_url: null,
  author_address: null,
  author_name: null,
  raw: null,
} as const;

/**
 * Tombstone redaction: removed (mod) / deleted (author) / takedown (operator
 * blocklist) comments keep their row so thread structure survives, but their
 * content is never served. Served rows also never carry other comments'
 * content through their `raw` (see redactRaw).
 */
function serve(row: ServedComment): ServedComment {
  if (!row.removed && !row.deleted && !row.takedown) return { ...row, raw: redactRaw(row.raw) };
  return { ...row, ...TOMBSTONE_REDACTION };
}

// ── communities ────────────────────────────────────────────────────────────

/**
 * Insert or refresh a community row.
 *
 * `safe_for_work` cannot use the COALESCE-keeps-the-old-value rule the other
 * columns use: NULL is a real value there (the owner declared nothing), not a
 * missing one. So it is written only when the caller passes the key at all —
 * a crawl that resolved the community states all three outcomes, and merely
 * scheduling an address leaves the last declaration alone.
 */
export function upsertCommunity(c: Pick<Community, 'address'> & Partial<Community>): void {
  getDb()
    .prepare(
      `INSERT INTO communities (address, title, description, added_at, last_indexed_at, last_complete_posts_crawl_at, safe_for_work)
       VALUES (@address, @title, @description, @added_at, @last_indexed_at, @last_complete_posts_crawl_at, @safe_for_work)
       ON CONFLICT(address) DO UPDATE SET
         title = COALESCE(excluded.title, communities.title),
         description = COALESCE(excluded.description, communities.description),
         last_indexed_at = COALESCE(excluded.last_indexed_at, communities.last_indexed_at),
         last_complete_posts_crawl_at = COALESCE(excluded.last_complete_posts_crawl_at, communities.last_complete_posts_crawl_at),
         safe_for_work = CASE WHEN @observed_safe_for_work = 1
           THEN excluded.safe_for_work ELSE communities.safe_for_work END`,
    )
    .run({
      address: c.address,
      title: c.title ?? null,
      description: c.description ?? null,
      added_at: c.added_at ?? nowSec(),
      last_indexed_at: c.last_indexed_at ?? null,
      last_complete_posts_crawl_at: c.last_complete_posts_crawl_at ?? null,
      safe_for_work: c.safe_for_work ?? null,
      observed_safe_for_work: 'safe_for_work' in c ? 1 : 0,
    });
  // Re-resolve here rather than leaving it to the caller: safe_for_work is the
  // primary NSFW signal, and a signal that only takes effect when someone
  // remembers to apply it is the kind of thing that rots silently.
  if ('safe_for_work' in c) applyNsfwSignals();
}

export interface CommunitySummary extends Community {
  post_count: number;
  /** Latest visible post or reply, unix seconds; null when there is none. */
  last_activity_at: number | null;
}

/**
 * `new` = most recently added to this index; `active` = latest visible post or
 * reply. Omitted = most posts first.
 */
export type CommunitySort = 'new' | 'active';

const COMMUNITY_VISIBLE = 'cm.pending_approval = 0 AND cm.removed = 0 AND cm.deleted = 0 AND cm.takedown = 0';

// A comment's timestamp is author-claimed. Capping it at when this indexer
// first saw the comment keeps a future-dated post from pinning its community
// to the top of `active`.
const COMMUNITY_SELECT = `SELECT c.*,
            (SELECT COUNT(*) FROM comments cm
              WHERE cm.community_address = c.address AND cm.depth = 0 AND ${COMMUNITY_VISIBLE}) AS post_count,
            (SELECT MAX(MIN(cm.timestamp, COALESCE(cm.first_seen_at, cm.timestamp))) FROM comments cm
              WHERE cm.community_address = c.address AND ${COMMUNITY_VISIBLE}) AS last_activity_at
       FROM communities c`;

const COMMUNITY_ORDER: Record<CommunitySort | 'posts', string> = {
  posts: 'post_count DESC',
  new: 'c.added_at DESC',
  active: 'last_activity_at DESC NULLS LAST',
};

export function listCommunities(sort?: CommunitySort): CommunitySummary[] {
  return all<CommunitySummary>(`${COMMUNITY_SELECT} ORDER BY ${COMMUNITY_ORDER[sort ?? 'posts']}, c.address ASC`);
}

export function getCommunity(address: string): CommunitySummary | undefined {
  return one<CommunitySummary>(`${COMMUNITY_SELECT} WHERE c.address = @address`, { address });
}

// ── NSFW signals ─────────────────────────────────────────────────────────────

/**
 * `community.features.safeForWork` is the protocol's own, owner-declared answer
 * to "is this community NSFW?" — optional, so genuinely three-state. Four
 * signals resolve one community, most authoritative first:
 *
 *   1. `override`             — the operator's own file (NSFW_OVERRIDES_SOURCE,
 *      see ../nsfw.ts). States NSFW *and* not-NSFW, so a bad verdict is fixable.
 *   2. `safeForWork`          — the community's `features.safeForWork`, as the
 *      crawler last saw it. The owner's own declaration.
 *   3. `directorySafeForWork` — the `features.safeForWork` of the directory the
 *      address is listed under (DIRECTORY_DEFAULTS_SOURCE), for a community
 *      whose owner never set the feature.
 *   4. `inferred`             — any served comment (not a tombstone or in the
 *      mod queue) carries the protocol's `nsfw` flag, so the community accepts
 *      NSFW content.
 *
 * Signals 2 and 3 are held in `safeForWork` polarity all the way here, exactly
 * like 5chan does: `undefined` (never declared) has to stay distinguishable
 * from `true`, so it can fall through to the next signal instead of being read
 * as either verdict.
 */
export interface NsfwSignals {
  override?: boolean;
  safeForWork?: boolean;
  directorySafeForWork?: boolean;
  inferred: boolean;
}

/** The one inversion point: `safeForWork === false` is what "NSFW" means. */
const notSafeForWork = (safeForWork: boolean | undefined): boolean | undefined =>
  safeForWork === undefined ? undefined : !safeForWork;

/** Precedence lives here and nowhere else: first signal with an opinion wins. */
export function resolveNsfw(signals: NsfwSignals): boolean {
  return (
    signals.override ??
    notSafeForWork(signals.safeForWork) ??
    notSafeForWork(signals.directorySafeForWork) ??
    signals.inferred
  );
}

/** Operator override entry: forces one community NSFW or explicitly not-NSFW. */
export interface NsfwOverride {
  address: string;
  nsfw: boolean;
  reason: string | null;
}

/**
 * Signals 1 and 3, held in memory so either can be replaced on its own. Signal 2
 * lives in the communities table instead, written by the crawl that observed it.
 */
let nsfwOverrides = new Map<string, boolean>();
let directorySafeForWork = new Map<string, boolean>();
/**
 * False while some of DIRECTORY_DEFAULTS_SOURCE has not been read: from startup
 * until the crawler has fetched the lists (the server is already serving by
 * then), and after a read that missed a list. Until then the map is not the
 * whole answer for any address.
 */
let directoryComplete = !config.directoryDefaultsSource;

/** A stored `safe_for_work` cell back as the three-state flag it represents. */
const storedSafeForWork = (value: number | null): boolean | undefined =>
  value === null ? undefined : value === 1;

/**
 * Recompute every community's resolved `nsfw` column from the current signals.
 * Cheap enough to run whenever any of them changes: the inference query reads
 * the partial index over flagged comments, and instances index tens of
 * communities, not millions.
 */
export function applyNsfwSignals(
  overrides = nsfwOverrides,
  directory = directorySafeForWork,
  complete = directoryComplete,
): void {
  const database = getDb();
  // Only comments still served count. A flagged post that moderators removed
  // (or its author deleted, or the operator took down) is not content the
  // community carries, and counting it would pin the community NSFW for good:
  // a comment's own flag never clears (see insertComments).
  const inferred = new Set(
    (
      database
        .prepare(
          `SELECT DISTINCT community_address AS address FROM comments
            WHERE nsfw = 1 AND pending_approval = 0 AND removed = 0 AND deleted = 0 AND takedown = 0`,
        )
        .all() as { address: string }[]
    ).map((r) => r.address),
  );
  const rows = database.prepare('SELECT address, nsfw, safe_for_work FROM communities').all() as {
    address: string;
    nsfw: number;
    safe_for_work: number | null;
  }[];
  const update = database.prepare('UPDATE communities SET nsfw = @nsfw WHERE address = @address');

  database.transaction(() => {
    for (const row of rows) {
      const signals: NsfwSignals = {
        override: overrides.get(row.address),
        safeForWork: storedSafeForWork(row.safe_for_work),
        directorySafeForWork: directory.get(row.address),
        inferred: inferred.has(row.address),
      };
      // Not read yet is not "listed nowhere": a list not read yet may name the
      // address NSFW, and the stricter directory verdict wins. Unless a signal
      // that outranks the directory decides, keep a stored NSFW verdict instead
      // of lowering it on what was read so far.
      const awaitingDirectory = !complete && signals.override === undefined && signals.safeForWork === undefined;
      const next = (resolveNsfw(signals) || (awaitingDirectory && row.nsfw === 1)) ? 1 : 0;
      if (next !== row.nsfw) update.run({ address: row.address, nsfw: next });
    }
  })();
}

/** Apply operator overrides (see ../nsfw.ts for the file loader). */
export function setNsfwOverrides(entries: NsfwOverride[]): void {
  const next = new Map(entries.map((e) => [e.address, e.nsfw]));
  applyNsfwSignals(next);
  nsfwOverrides = next;
}

/**
 * Apply the directory-level `features.safeForWork` flags, already joined to
 * addresses (see crawler/crawler.ts). An address listed under two directories
 * takes the stricter verdict — one NSFW directory is enough to keep it out of a
 * safe-default search. `complete` is false when some directory's list could not
 * be read: NSFW verdicts among the entries apply at once, but no stored NSFW
 * verdict is lowered until a complete read (see applyNsfwSignals). A partial
 * read adds to the verdicts earlier reads found rather than replacing them: the
 * list it missed may be one an earlier read reached, and a community added
 * since has no stored verdict to fall back on. Only a complete read replaces
 * the lot.
 */
export function setDirectorySafeForWork(entries: { address: string; safeForWork: boolean }[], complete = true): void {
  const next = complete ? new Map<string, boolean>() : new Map(directorySafeForWork);
  for (const { address, safeForWork } of entries) next.set(address, (next.get(address) ?? true) && safeForWork);
  applyNsfwSignals(nsfwOverrides, next, complete);
  directorySafeForWork = next;
  directoryComplete = complete;
}

// ── posts / threads ──────────────────────────────────────────────────────────

export interface PostPage {
  posts: ServedComment[];
  page: number;
  limit: number;
  total: number;
}

/**
 * The narrowing every listing and search shares. `visibility` is the base row
 * filter: VISIBLE (no tombstones) for listings and text search, NOT_PENDING for
 * the one lookup that serves tombstones on purpose (see searchPosts).
 */
function buildFilters(o: ListOpts, visibility = VISIBLE): { where: string[]; params: Record<string, unknown> } {
  const where = [visibility];
  const params: Record<string, unknown> = {};
  if (!o.includeReplies) where.push('c.depth = 0');
  if (o.nsfw === false) where.push(NOT_NSFW);
  if (o.community) {
    where.push('c.community_address = @community');
    params.community = o.community;
  }
  if (o.time && o.time !== 'all') {
    where.push('c.timestamp >= @since');
    params.since = nowSec() - TIME_WINDOW[o.time];
  }
  return { where, params };
}

export function listPosts(o: ListOpts = {}): PostPage {
  const limit = Math.min(Math.max(o.limit ?? 25, 1), 100);
  const page = Math.max(o.page ?? 1, 1);
  const offset = (page - 1) * limit;
  const { where, params } = buildFilters(o);
  const w = where.join(' AND ');
  const order = ORDER_BY[o.sort ?? 'new'];
  const posts = all<ServedComment>(
    `${SERVED_SELECT} WHERE ${w} ORDER BY ${order} LIMIT @limit OFFSET @offset`,
    { ...params, limit, offset },
  );
  const total =
    one<{ n: number }>(`SELECT COUNT(*) AS n FROM comments c ${JOIN_COMMUNITY} WHERE ${w}`, params)?.n ?? 0;
  return { posts: posts.map(serve), page, limit, total };
}

export interface Thread {
  post: ServedComment;
  replies: ServedComment[];
}

/**
 * Threads are served forever, even after they disappear upstream (that's the
 * point of the archive). Removed/deleted comments come back as redacted
 * tombstones; only pending-approval rows are hidden entirely.
 */
export function getThread(cid: string): Thread | null {
  const post = one<ServedComment>(`${SERVED_SELECT} WHERE c.cid = @cid AND ${NOT_PENDING}`, { cid });
  if (!post) return null;
  const replies = all<ServedComment>(
    `${SERVED_SELECT}
      WHERE c.post_cid = @root AND c.cid != @root AND ${NOT_PENDING}
      ORDER BY c.timestamp ASC`,
    { root: post.post_cid },
  );
  return { post: serve(post), replies: replies.map(serve) };
}

// ── operator takedown blocklist ──────────────────────────────────────────────

export type BlocklistScope = 'comment' | 'thread';

export interface BlocklistEntry {
  cid: string;
  /** "comment" redacts one comment; "thread" redacts a post AND all its replies. */
  scope: BlocklistScope;
  reason: string | null;
}

/** The active blocklist, kept in memory so ingest can consult it per comment. */
let blocklist = new Map<string, BlocklistEntry>();

/** The entry redacting this comment, if any (its own CID, or its thread's root). */
function blockedBy(
  cid: string,
  postCid: string,
  list: Map<string, BlocklistEntry> = blocklist,
): BlocklistEntry | undefined {
  const own = list.get(cid);
  if (own) return own;
  const root = list.get(postCid);
  return root?.scope === 'thread' ? root : undefined;
}

/**
 * Apply the operator blocklist (see ../blocklist.ts for the file loader).
 * Same serve-time redaction as removed/deleted tombstones, but operator-owned
 * and fully reversible: content columns are never touched — only the `takedown`
 * flag and the FTS index. Rows whose entry disappeared from the list are
 * restored (flag cleared, FTS re-indexed from the stored content), except
 * takedowns that came with an imported snapshot (imported_takedowns), which
 * no blocklist can lift: the source redacted them before export.
 */
export function setBlocklist(entries: BlocklistEntry[]): void {
  const next = new Map(entries.map((e) => [e.cid, e]));
  const database = getDb();
  const deleteFts = database.prepare('DELETE FROM comments_fts WHERE cid = ?');
  const insertFts = database.prepare(
    'INSERT INTO comments_fts (cid, title, content, author_name) VALUES (@cid, @title, @content, @author_name)',
  );
  const redact = database.prepare(
    'UPDATE comments SET takedown = 1, takedown_reason = @reason WHERE cid = @cid',
  );
  const restore = database.prepare(
    'UPDATE comments SET takedown = 0, takedown_reason = NULL WHERE cid = ?',
  );
  const restoreImportedReason = database.prepare(
    'UPDATE comments SET takedown_reason = @reason WHERE cid = @cid AND takedown_reason IS NOT @reason',
  );

  database.transaction(() => {
    // Restore rows that are no longer matched by any entry.
    const taken = database
      .prepare(
        `SELECT c.cid, c.post_cid, c.title, c.content, c.author_name, c.pending_approval, c.removed, c.deleted,
                i.cid IS NOT NULL AS imported, i.reason AS imported_reason
           FROM comments c LEFT JOIN imported_takedowns i ON i.cid = c.cid
          WHERE c.takedown = 1`,
      )
      .all() as (Pick<
      Comment,
      'cid' | 'post_cid' | 'title' | 'content' | 'author_name' | 'pending_approval' | 'removed' | 'deleted'
    > & { imported: number; imported_reason: string | null })[];
    for (const row of taken) {
      if (blockedBy(row.cid, row.post_cid, next)) continue;
      if (row.imported) {
        // Stays taken down. Only the source's reason comes back, in case an
        // operator entry for the same CID had replaced it.
        restoreImportedReason.run({ cid: row.cid, reason: row.imported_reason });
        continue;
      }
      restore.run(row.cid);
      // Back into search — unless the row is a tombstone for other reasons.
      if (!row.pending_approval && !row.removed && !row.deleted) {
        deleteFts.run(row.cid); // defensive: never double-index
        insertFts.run({ cid: row.cid, title: row.title, content: row.content, author_name: row.author_name });
      }
    }

    // Redact everything the blocklist matches (idempotent on re-application).
    for (const e of entries) {
      const targets = database
        .prepare(
          e.scope === 'thread'
            ? 'SELECT cid FROM comments WHERE cid = @cid OR post_cid = @cid'
            : 'SELECT cid FROM comments WHERE cid = @cid',
        )
        .all({ cid: e.cid }) as { cid: string }[];
      for (const t of targets) {
        redact.run({ cid: t.cid, reason: e.reason });
        deleteFts.run(t.cid);
      }
    }
    // Restoring flagged content and updating its community must commit together.
    applyNsfwSignals();
  })();
  blocklist = next;
}

// ── snapshot export ──────────────────────────────────────────────────────────

/**
 * Every comment the API serves, redacted exactly as getThread redacts it, for
 * the snapshot export (see ../snapshot.ts): mod-queue rows are left out, and
 * removed, deleted and taken-down comments keep their row with the content
 * nulled, so thread structure survives. Grouped by thread, original post first.
 *
 * `extra` is the operator blocklist read straight from its file. It can only
 * add takedowns on top of the stored flags, never lift one, so a snapshot
 * taken before the server's next poll still honours a just-added entry. It is
 * applied to the yielded rows only; the database is not written.
 *
 * Iterates a live statement: the connection stays busy until the generator is
 * exhausted or returned, so the caller must not run other queries meanwhile.
 */
export function* servedComments(extra: BlocklistEntry[] = []): Generator<ServedComment> {
  const list = new Map(extra.map((e) => [e.cid, e]));
  const rows = getDb()
    .prepare(
      `${SERVED_SELECT} WHERE ${NOT_PENDING}
        ORDER BY c.community_address, c.post_cid, c.depth > 0, c.timestamp, c.cid`,
    )
    .iterate() as IterableIterator<ServedComment>;
  for (const row of rows) {
    const hit = row.takedown ? undefined : blockedBy(row.cid, row.post_cid, list);
    yield serve(hit ? { ...row, takedown: 1, takedown_reason: hit.reason } : row);
  }
}

// ── snapshot import ──────────────────────────────────────────────────────────

/** Every stored community and comment, served or not. Zero for both = a fresh database. */
export function storedCounts(): { communities: number; comments: number } {
  return one<{ communities: number; comments: number }>(
    'SELECT (SELECT COUNT(*) FROM communities) AS communities, (SELECT COUNT(*) FROM comments) AS comments',
  )!;
}

export interface SnapshotWriter {
  community(row: Community): void;
  /** False when the row was skipped (mod-queue content is never stored). */
  comment(row: Comment): boolean;
}

/**
 * Writers for loading snapshot rows (see ../import-snapshot.ts) into an empty
 * database. The caller owns the transaction and has validated each row.
 *
 * A removed, deleted or taken-down row is stored with its content columns
 * nulled whatever the snapshot holds, and never enters the FTS index. A
 * snapshot takedown is also recorded in imported_takedowns, so setBlocklist
 * never lifts it. `extra` is the operator's own blocklist: it redacts matching
 * rows the same reversible way setBlocklist does, keeping their content.
 */
export function snapshotWriter(extra: BlocklistEntry[] = []): SnapshotWriter {
  const database = getDb();
  const list = new Map(extra.map((e) => [e.cid, e]));
  const insertCommunity = database.prepare(
    `INSERT INTO communities
       (address, title, description, added_at, last_indexed_at, last_complete_posts_crawl_at, safe_for_work, nsfw)
     VALUES
       (@address, @title, @description, @added_at, @last_indexed_at, @last_complete_posts_crawl_at, @safe_for_work, @nsfw)`,
  );
  const insertComment = database.prepare(
    `INSERT INTO comments
       (cid, community_address, post_cid, parent_cid, depth, timestamp,
        author_address, author_name, title, content, link, thumbnail_url,
        upvote_count, downvote_count, reply_count, raw, indexed_at, removed_at,
        first_seen_at, last_seen_at, pending_approval, removed, deleted, mod_reason, upstream_archived,
        nsfw, takedown, takedown_reason)
     VALUES
       (@cid, @community_address, @post_cid, @parent_cid, @depth, @timestamp,
        @author_address, @author_name, @title, @content, @link, @thumbnail_url,
        @upvote_count, @downvote_count, @reply_count, @raw, @indexed_at, @removed_at,
        @first_seen_at, @last_seen_at, 0, @removed, @deleted, @mod_reason, @upstream_archived,
        @nsfw, @takedown, @takedown_reason)`,
  );
  const insertImportedTakedown = database.prepare(
    'INSERT INTO imported_takedowns (cid, reason) VALUES (@cid, @reason)',
  );
  const insertFts = database.prepare(
    'INSERT INTO comments_fts (cid, title, content, author_name) VALUES (@cid, @title, @content, @author_name)',
  );

  return {
    community(row) {
      insertCommunity.run(row);
    },
    comment(row) {
      if (row.pending_approval) return false;
      const tombstone = Boolean(row.removed || row.deleted || row.takedown);
      const stored = tombstone ? { ...row, ...TOMBSTONE_REDACTION } : row;
      const blocked = row.takedown ? undefined : blockedBy(row.cid, row.post_cid, list);
      insertComment.run({
        ...stored,
        takedown: row.takedown || blocked ? 1 : 0,
        takedown_reason: row.takedown ? row.takedown_reason : (blocked?.reason ?? null),
      });
      if (row.takedown) insertImportedTakedown.run({ cid: row.cid, reason: row.takedown_reason });
      if (!tombstone && !blocked) {
        insertFts.run({ cid: row.cid, title: row.title, content: row.content, author_name: row.author_name });
      }
      return true;
    },
  };
}

// ── search ───────────────────────────────────────────────────────────────────

/**
 * Turn raw user input into a safe FTS5 MATCH expression (AND of prefix terms).
 * `column` restricts every term to one FTS column, which is how `selftext`
 * searches the body alone; `:` is among the stripped characters, so user input
 * can never open a column filter of its own.
 */
function toFtsQuery(q: string, column?: 'content'): string {
  const prefix = column ? `${column}:` : '';
  return q
    .replace(/["()*:^]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `${prefix}"${t}"*`)
    .join(' ');
}

/** Free text and `selftext` share one MATCH expression, ANDed together. */
function toMatch(o: { q?: string; selftext?: string }): string {
  return [toFtsQuery(o.q ?? ''), toFtsQuery(o.selftext ?? '', 'content')].filter(Boolean).join(' ');
}

/** A URL's host, lowercased — NULL for anything that will not parse as a URL. */
function linkHost(link: string | null): string | null {
  if (!link) return null;
  try {
    return new URL(link).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * `site` normally arrives as a bare domain, but a pasted URL has to work too, so
 * both go through the same parser (which also handles case, ports, paths and
 * IDN). Input that will not parse is kept as typed rather than dropped: a filter
 * that quietly disappears would widen the results instead of narrowing them.
 */
function normalizeSite(value: string): string {
  const raw = value.trim();
  if (!raw) return '';
  return linkHost(raw.includes('://') ? raw : `https://${raw}`) ?? raw.toLowerCase();
}

/** A LIKE pattern matching `value` anywhere, with LIKE's wildcards escaped. */
function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Address or display name, either one, exactly — see SearchFilters.author. */
const AUTHOR_SQL =
  '(c.author_address = @author COLLATE NOCASE OR c.author_name = @author COLLATE NOCASE)';

/**
 * Host equality, plus a dot-anchored suffix test for subdomains. The suffix is
 * compared with substr/= rather than LIKE so the domain cannot carry wildcards,
 * and the leading '.' is what stops `notexample.com` matching `example.com`.
 */
const SITE_SQL = `(link_host(c.link) = @site
     OR substr(link_host(c.link), -(length(@site) + 1)) = '.' || @site)`;

/** Substring of the link — necessarily unindexed, unlike SITE_SQL's equality. */
const URL_SQL = "c.link LIKE @url ESCAPE '\\'";

/** A post is a text post when it carries no link, a link post when it does. */
const SELF_POST = "(c.link IS NULL OR c.link = '')";
const LINK_POST = "(c.link IS NOT NULL AND c.link != '')";

/**
 * The advanced filters as WHERE terms. `selftext` is absent on purpose: it is
 * part of the MATCH expression (see toMatch), not a column filter.
 */
function buildSearchFilters(o: SearchFilters): { where: string[]; params: Record<string, unknown> } {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  const author = o.author?.trim();
  if (author) {
    where.push(AUTHOR_SQL);
    params.author = author;
  }
  const site = normalizeSite(o.site ?? '');
  if (site) {
    where.push(SITE_SQL);
    params.site = site;
  }
  const url = o.url?.trim();
  if (url) {
    where.push(URL_SQL);
    params.url = likeContains(url);
  }
  if (o.self === 'yes') where.push(SELF_POST);
  if (o.self === 'no') where.push(LINK_POST);
  return { where, params };
}

/**
 * `q` when the whole of it is one CID, in canonical string form; undefined for
 * anything else. A comment CID pasted into a search box is one long opaque
 * token the FTS index can never match, so searchPosts looks it up by
 * `comments.cid` instead. Recognised by parsing, not by pattern: CIDv0 (`Qm…`,
 * base58btc) and CIDv1 (`bafy…` base32, plus the `z…`/`k…` multibase forms) are
 * accepted by structure — alphabet, varints, digest length — so an ordinary
 * word never is (checked against a 236k-word dictionary: no hits). The
 * mixed-input rule is deliberately strict: a CID with other words around it is
 * a text search, exactly as before. A CID names one comment, so extra words
 * could only narrow it to nothing, and guessing which half the user meant would
 * make the answer depend on the tokenizer. The canonical form is what the
 * network hands the crawler and so what is stored, hence what is compared —
 * the same CID typed in another multibase (`z…`) still finds it.
 */
function parseCid(q: string | undefined): string | undefined {
  const raw = q?.trim();
  if (!raw || /\s/.test(raw)) return undefined;
  try {
    return CID.parse(raw).toString();
  } catch {
    return undefined;
  }
}

export function searchPosts(o: ListOpts & SearchFilters & { q?: string; status?: SearchStatus }): PostPage {
  const cid = parseCid(o.q);
  // A CID is not text: it takes q's place as an exact `comments.cid` term and
  // never reaches the FTS index. `selftext` still does, and still narrows.
  const match = toMatch({ q: cid ? undefined : o.q, selftext: o.selftext });
  const filters = buildSearchFilters(o);
  // Nothing to search on. `community`/`time`/`nsfw` narrow a search rather than
  // being one, so they still land here — but any content filter makes an empty
  // `q` a real query, which is what `author:lena.bso` with no words has to mean.
  if (!cid && !match && filters.where.length === 0) return { posts: [], page: 1, limit: o.limit ?? 25, total: 0 };

  const limit = Math.min(Math.max(o.limit ?? 25, 1), 100);
  const page = Math.max(o.page ?? 1, 1);
  const offset = (page - 1) * limit;

  // Text search hides tombstones: they have no content to match. A comment
  // asked for by its CID is served the way /api/posts/:cid serves it — the same
  // NOT_PENDING filter, the same `serve` redaction — so pending-approval rows
  // never appear and a removed/deleted/taken-down one comes back as its
  // tombstone: the answer to "this exact comment" is "removed", not "no such
  // comment". Only for the bare lookup, though. `author`/`site`/`url`/`self`/
  // `selftext` compare columns the tombstone redacts, and a yes/no answer over
  // redacted content would be a side channel around the blocklist, so with any
  // of them set tombstones stay hidden exactly as in text search.
  const bare = cid !== undefined && !match && filters.where.length === 0;
  const { where, params } = buildFilters(o, bare ? NOT_PENDING : VISIBLE);
  if (o.status === 'active' || o.status === 'archived') {
    where.push(`(${ARCHIVED_SQL}) = @archived`);
    params.archived = o.status === 'archived' ? 1 : 0;
  }
  if (cid) {
    where.push('c.cid = @cid');
    params.cid = cid;
  }
  // One AND-ed list: every filter narrows the previous ones instead of
  // replacing them, and the same list is reused for the total.
  where.push(...filters.where);
  Object.assign(params, filters.params);
  const w = where.join(' AND ');

  // With text to match, FTS drives the query and the filters narrow its rows.
  // With filters alone there is nothing to MATCH, so this degrades to the same
  // filtered scan /api/posts already runs — and relevance has nothing to rank,
  // hence newest-first.
  const from = match
    ? `comments_fts f JOIN comments c ON c.cid = f.cid ${JOIN_COMMUNITY} ${JOIN_ROOT}`
    : `comments c ${JOIN_COMMUNITY} ${JOIN_ROOT}`;
  const matched = match ? 'comments_fts MATCH @match AND ' : '';
  if (match) params.match = match;
  // 'top'/'replies'/'new'/'old' sort, defaulting to FTS relevance where there is any.
  const order = match ? (o.sort ? ORDER_BY[o.sort] : 'f.rank') : ORDER_BY[o.sort ?? 'new'];

  const posts = all<ServedComment>(
    `SELECT c.*, ${ARCHIVED_SQL} AS archived FROM ${from}
      WHERE ${matched}${w}
      ORDER BY ${order} LIMIT @limit OFFSET @offset`,
    { ...params, limit, offset },
  );
  const total =
    one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${from} WHERE ${matched}${w}`, params)?.n ?? 0;
  return { posts: posts.map(serve), page, limit, total };
}

// ── writes (used by the crawler / seed) ──────────────────────────────────────

export interface CommentInput {
  cid: string;
  community_address: string;
  post_cid: string;
  depth: number;
  timestamp: number;
  parent_cid?: string | null;
  author_address?: string | null;
  author_name?: string | null;
  title?: string | null;
  content?: string | null;
  link?: string | null;
  thumbnail_url?: string | null;
  upvote_count?: number;
  downvote_count?: number;
  reply_count?: number;
  raw?: string | null;
  indexed_at?: number;
  first_seen_at?: number;
  last_seen_at?: number;
  pending_approval?: boolean;
  removed?: boolean;
  deleted?: boolean;
  mod_reason?: string | null;
  upstream_archived?: boolean;
  nsfw?: boolean;
}

/**
 * Ingest crawled comments. Archive-forever semantics:
 *
 * - Rows are inserted once and never deleted; re-crawls only refresh mutable
 *   state (votes, reply counts, moderation flags, last_seen_at).
 * - Content fields are only ever COALESCEd — an upstream update can never blank
 *   out content we already archived.
 * - `pending_approval` (mod-queue) comments are never inserted. If an update
 *   flags an already-indexed comment as pending, the row is kept but stops
 *   being served (and leaves the FTS index).
 * - removed/deleted comments stay as rows (tombstones) but leave the FTS index.
 * - a servable comment whose title, content or author name changed (an author
 *   edit) is re-indexed, so search matches what is stored.
 * - blocklisted CIDs (operator takedown) are marked on insert and never enter
 *   the FTS index — re-crawling cannot resurrect a takedown.
 * - `nsfw` only ever ratchets up, so a page that omits the flag cannot quietly
 *   un-flag a comment (and with it its community's inferred verdict).
 *
 * Returns the number of newly inserted comments.
 */
export function insertComments(rows: CommentInput[]): number {
  const database = getDb();
  const selectPrior = database.prepare(
    `SELECT community_address, pending_approval, removed, deleted, takedown, title, content, author_name
       FROM comments WHERE cid = ?`,
  );
  const moveCommunityArchive = database.prepare(
    'UPDATE comments SET community_address = @next WHERE community_address = @prior',
  );
  const insert = database.prepare(
    `INSERT INTO comments
       (cid, community_address, post_cid, parent_cid, depth, timestamp,
        author_address, author_name, title, content, link, thumbnail_url,
        upvote_count, downvote_count, reply_count, raw, indexed_at, removed_at,
        first_seen_at, last_seen_at, pending_approval, removed, deleted, mod_reason, upstream_archived,
        nsfw, takedown, takedown_reason)
     VALUES
       (@cid, @community_address, @post_cid, @parent_cid, @depth, @timestamp,
        @author_address, @author_name, @title, @content, @link, @thumbnail_url,
        @upvote_count, @downvote_count, @reply_count, @raw, @indexed_at, @removed_at,
        @first_seen_at, @last_seen_at, 0, @removed, @deleted, @mod_reason, COALESCE(@upstream_archived, 0),
        @nsfw, @takedown, @takedown_reason)`,
  );
  const update = database.prepare(
    `UPDATE comments SET
        community_address = @community_address,
        upvote_count = @upvote_count,
        downvote_count = @downvote_count,
        reply_count = @reply_count,
        last_seen_at = @last_seen_at,
        pending_approval = @pending_approval,
        removed = @removed,
        deleted = @deleted,
        upstream_archived = COALESCE(@upstream_archived, upstream_archived),
        -- Sticky NSFW: a page that simply omits the flag must
        -- not silently un-flag content a safe-default search relies on. An
        -- operator override is how a wrong NSFW verdict gets corrected.
        nsfw = MAX(nsfw, @nsfw),
        mod_reason = COALESCE(@mod_reason, mod_reason),
        title = COALESCE(@title, title),
        content = COALESCE(@content, content),
        link = COALESCE(@link, link),
        thumbnail_url = COALESCE(@thumbnail_url, thumbnail_url),
        author_address = COALESCE(@author_address, author_address),
        author_name = COALESCE(@author_name, author_name),
        raw = COALESCE(@raw, raw),
        removed_at = CASE WHEN @removed = 1 OR @deleted = 1 OR @pending_approval = 1
                          THEN COALESCE(removed_at, @now) ELSE NULL END
      WHERE cid = @cid`,
  );
  const insertFts = database.prepare(
    'INSERT INTO comments_fts (cid, title, content, author_name) VALUES (@cid, @title, @content, @author_name)',
  );
  const deleteFts = database.prepare('DELETE FROM comments_fts WHERE cid = ?');
  const selectStored = database.prepare('SELECT title, content, author_name FROM comments WHERE cid = ?');

  const tx = database.transaction((items: CommentInput[]) => {
    let inserted = 0;
    const now = nowSec();
    for (const r of items) {
      const pending = r.pending_approval ? 1 : 0;
      const removed = r.removed ? 1 : 0;
      const deleted = r.deleted ? 1 : 0;
      const seenAt = r.last_seen_at ?? now;
      const row = {
        cid: r.cid,
        community_address: r.community_address,
        post_cid: r.post_cid,
        depth: r.depth,
        timestamp: r.timestamp,
        parent_cid: r.parent_cid ?? null,
        author_address: r.author_address ?? null,
        author_name: r.author_name ?? null,
        title: r.title ?? null,
        content: r.content ?? null,
        link: r.link ?? null,
        thumbnail_url: r.thumbnail_url ?? null,
        upvote_count: r.upvote_count ?? 0,
        downvote_count: r.downvote_count ?? 0,
        reply_count: r.reply_count ?? 0,
        raw: r.raw ?? null,
        pending_approval: pending,
        removed,
        deleted,
        mod_reason: r.mod_reason ?? null,
        upstream_archived: typeof r.upstream_archived === 'boolean' ? Number(r.upstream_archived) : null,
        nsfw: r.nsfw ? 1 : 0,
        last_seen_at: seenAt,
        now,
      };

      const prior = selectPrior.get(r.cid) as
        | Pick<
            Comment,
            'community_address' | 'pending_approval' | 'removed' | 'deleted' | 'takedown' | 'title' | 'content' | 'author_name'
          >
        | undefined;
      if (prior && prior.community_address !== r.community_address) {
        // Seeing any still-live row through a canonical alias proves that the
        // complete archive under its previous address belongs here too.
        moveCommunityArchive.run({ prior: prior.community_address, next: r.community_address });
      }
      const blocked = blockedBy(r.cid, row.post_cid);

      if (!prior) {
        // Mod-queue content is never indexed. When it's later approved and
        // shows up normally, it gets inserted like any other comment.
        if (pending) continue;
        insert.run({
          ...row,
          indexed_at: r.indexed_at ?? now,
          first_seen_at: r.first_seen_at ?? seenAt,
          removed_at: removed || deleted ? now : null,
          takedown: blocked ? 1 : 0,
          takedown_reason: blocked?.reason ?? null,
        });
        if (!removed && !deleted && !blocked) {
          insertFts.run({ cid: row.cid, title: row.title, content: row.content, author_name: row.author_name });
        }
        inserted++;
        continue;
      }

      update.run(row);
      const wasServable = !prior.pending_approval && !prior.removed && !prior.deleted && !prior.takedown;
      const isServable = !pending && !removed && !deleted && !blocked && !prior.takedown;
      // An author edit arrives as new text on the same CID. The UPDATE above
      // stored it, so a row that stays servable has to be re-indexed too, or
      // search keeps matching the old words and never the new ones.
      const edited =
        (row.title !== null && row.title !== prior.title)
        || (row.content !== null && row.content !== prior.content)
        || (row.author_name !== null && row.author_name !== prior.author_name);
      if (wasServable && !isServable) {
        deleteFts.run(r.cid);
      } else if (isServable && (!wasServable || edited)) {
        const stored = selectStored.get(r.cid) as Pick<Comment, 'title' | 'content' | 'author_name'>;
        deleteFts.run(r.cid); // drops the edited-away text; never double-indexes
        insertFts.run({ cid: r.cid, title: stored.title, content: stored.content, author_name: stored.author_name });
      }
    }
    return inserted;
  });
  return tx(rows);
}

export interface Stats {
  communities: number;
  posts: number;
  replies: number;
  lastIndexedAt: number | null;
}

export function stats(): Stats {
  const visible = 'pending_approval = 0 AND removed = 0 AND deleted = 0 AND takedown = 0';
  return {
    communities: one<{ n: number }>('SELECT COUNT(*) AS n FROM communities')?.n ?? 0,
    posts: one<{ n: number }>(`SELECT COUNT(*) AS n FROM comments WHERE depth = 0 AND ${visible}`)?.n ?? 0,
    replies: one<{ n: number }>(`SELECT COUNT(*) AS n FROM comments WHERE depth > 0 AND ${visible}`)?.n ?? 0,
    lastIndexedAt: one<{ t: number | null }>('SELECT MAX(last_indexed_at) AS t FROM communities')?.t ?? null,
  };
}

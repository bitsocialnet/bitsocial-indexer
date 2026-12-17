/**
 * Snapshot import: load a published snapshot (see snapshot.ts) into a fresh
 * database, so a new mirror starts with the full history instead of only what
 * is still live upstream when it first crawls.
 *
 *   node dist/import-snapshot.js <dir-or-url>    (npm run import-snapshot -- <dir-or-url> in development)
 *
 * <dir-or-url> is a snapshot directory or its manifest.json, on disk or over
 * http(s), for example https://api.5archive.org/snapshots/latest/.
 *
 * Nothing is written until the manifest names the format and version this
 * indexer reads and both files match the size and SHA-256 it lists. A URL is
 * downloaded to a temporary directory first, each file capped at its listed
 * size. Communities and comments then go in in one transaction, which also
 * checks the record counts, so any failure leaves the database as it was.
 *
 * Only an empty database is accepted: no community and no comment. The import
 * never merges into, or overwrites, anything the instance crawled itself, so
 * run it before the server's first start.
 *
 * Rows keep the source's archive state: first and last seen times,
 * upstream_archived, nsfw, the removed/deleted/takedown flags, and each
 * community's last complete crawl. A thread the source already saw disappear
 * stays archived; one still live at export time is archived by this
 * instance's first complete crawl if it has gone since (see ARCHIVED_SQL).
 *
 * Tombstones stay tombstones: removed, deleted and taken-down rows are stored
 * with their content nulled whatever the file holds, and `raw` is never read
 * for content. A takedown in the snapshot is recorded in imported_takedowns
 * and never lifted, by this import or later by the server's blocklist. A
 * configured BLOCKLIST_SOURCE is read and applied to the imported rows as
 * well (an unreadable one aborts the import), and the server keeps applying it
 * as usual afterwards.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { compose, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { createGunzip } from 'node:zlib';
import { loadBlocklist } from './blocklist.js';
import { config } from './config.js';
import {
  getDb,
  snapshotWriter,
  storedCounts,
  type BlocklistEntry,
  type Comment,
  type Community,
} from './db/index.js';
import { SNAPSHOT_FORMAT, SNAPSHOT_VERSION, type SnapshotManifest } from './snapshot.js';

const FILES = ['communities.jsonl.gz', 'comments.jsonl.gz'] as const;
type SnapshotFileName = (typeof FILES)[number];

/** A manifest is a few hundred bytes; anything this large is not one. */
const MANIFEST_MAX_BYTES = 1 << 20;
const MANIFEST_TIMEOUT_MS = 30_000;

export interface ImportResult {
  manifest: SnapshotManifest;
  communities: number;
  comments: number;
  /** Mod-queue rows in the file, never stored. The exporter writes none. */
  skipped: number;
}

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Validate manifest.json. Throws on any other format, version or file listing. */
export function parseManifest(text: string): SnapshotManifest {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('manifest.json is not valid JSON');
  }
  const format = isRecord(data) ? data.format : undefined;
  if (!isRecord(data) || format !== SNAPSHOT_FORMAT) {
    throw new Error(`not a bitsocial-indexer snapshot: manifest format is ${JSON.stringify(format)}, expected "${SNAPSHOT_FORMAT}"`);
  }
  if (data.version !== SNAPSHOT_VERSION) {
    throw new Error(`unsupported snapshot version ${JSON.stringify(data.version)}; this indexer reads version ${SNAPSHOT_VERSION}`);
  }
  // Checked here, not when the import is reported: a bad date found after the
  // commit would fail the run with rows already written.
  const createdAt = data.created_at;
  if (typeof createdAt !== 'number' || !Number.isFinite(new Date(createdAt * 1000).getTime())) {
    throw new Error(`manifest.json has no valid created_at: ${String(createdAt)}`);
  }
  const files = isRecord(data.files) ? data.files : {};
  for (const name of FILES) {
    const file = files[name];
    const count = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
    if (
      !isRecord(file) ||
      !count(file.records) ||
      !count(file.bytes) ||
      typeof file.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(file.sha256)
    ) {
      throw new Error(`manifest.json does not list ${name} with records, bytes and sha256`);
    }
  }
  return data as unknown as SnapshotManifest;
}

/** Field readers for one snapshot line; each throws naming the file, line and field. */
function fields(value: unknown, where: string) {
  if (!isRecord(value)) throw new Error(`${where}: not a JSON object`);
  const fail = (key: string, want: string): never => {
    throw new Error(`${where}: "${key}" must be ${want}`);
  };
  const text = (key: string): string | null => {
    const v = value[key];
    if (v === undefined || v === null) return null;
    return typeof v === 'string' ? v : fail(key, 'a string or null');
  };
  const num = (key: string): number | null => {
    const v = value[key];
    if (v === undefined || v === null) return null;
    return typeof v === 'number' && Number.isFinite(v) ? v : fail(key, 'a number or null');
  };
  return {
    text,
    num,
    id: (key: string): string => text(key) || fail(key, 'a non-empty string'),
    required: (key: string): number => num(key) ?? fail(key, 'a number'),
    flag: (key: string): 0 | 1 => {
      const v = value[key];
      if (v === undefined || v === null || v === 0 || v === false) return 0;
      return v === 1 || v === true ? 1 : fail(key, '0 or 1');
    },
  };
}

/** A community line, as GET /api/communities serves it; the computed counts are dropped. */
function parseCommunity(value: unknown, where: string): Community {
  const f = fields(value, where);
  const sfw = f.num('safe_for_work');
  if (sfw !== null && sfw !== 0 && sfw !== 1) throw new Error(`${where}: "safe_for_work" must be 0, 1 or null`);
  return {
    address: f.id('address'),
    title: f.text('title'),
    description: f.text('description'),
    added_at: f.required('added_at'),
    last_indexed_at: f.num('last_indexed_at'),
    last_complete_posts_crawl_at: f.num('last_complete_posts_crawl_at'),
    safe_for_work: sfw,
    nsfw: f.flag('nsfw'),
  };
}

/** A comment line, as GET /api/posts/:cid serves it; the computed `archived` is dropped. */
function parseComment(value: unknown, where: string): Comment {
  const f = fields(value, where);
  return {
    cid: f.id('cid'),
    community_address: f.id('community_address'),
    post_cid: f.id('post_cid'),
    parent_cid: f.text('parent_cid'),
    depth: f.required('depth'),
    timestamp: f.required('timestamp'),
    author_address: f.text('author_address'),
    author_name: f.text('author_name'),
    title: f.text('title'),
    content: f.text('content'),
    link: f.text('link'),
    thumbnail_url: f.text('thumbnail_url'),
    upvote_count: f.num('upvote_count') ?? 0,
    downvote_count: f.num('downvote_count') ?? 0,
    reply_count: f.num('reply_count') ?? 0,
    raw: f.text('raw'),
    indexed_at: f.required('indexed_at'),
    removed_at: f.num('removed_at'),
    first_seen_at: f.num('first_seen_at'),
    last_seen_at: f.num('last_seen_at'),
    pending_approval: f.flag('pending_approval'),
    removed: f.flag('removed'),
    deleted: f.flag('deleted'),
    mod_reason: f.text('mod_reason'),
    upstream_archived: f.flag('upstream_archived'),
    nsfw: f.flag('nsfw'),
    takedown: f.flag('takedown'),
    takedown_reason: f.text('takedown_reason'),
  };
}

/** Parsed lines of a gzipped JSON Lines file, with each line's 1-based number. */
async function* jsonLines(path: string): AsyncGenerator<{ value: unknown; line: number }> {
  const name = basename(path);
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  let line = 0;
  function* parse(text: string): Generator<{ value: unknown; line: number }> {
    line++;
    if (!text) return;
    try {
      yield { value: JSON.parse(text), line };
    } catch {
      throw new Error(`${name} line ${line}: not valid JSON`);
    }
  }
  for await (const chunk of compose(createReadStream(path), createGunzip()) as AsyncIterable<Buffer>) {
    buffered += decoder.write(chunk);
    let start = 0;
    for (let nl = buffered.indexOf('\n'); nl !== -1; nl = buffered.indexOf('\n', start)) {
      yield* parse(buffered.slice(start, nl));
      start = nl + 1;
    }
    buffered = buffered.slice(start);
  }
  buffered += decoder.end();
  if (buffered) yield* parse(buffered);
}

/** Fail unless the file has exactly the size and SHA-256 the manifest lists. */
async function verifyFile(dir: string, name: SnapshotFileName, manifest: SnapshotManifest): Promise<void> {
  const expected = manifest.files[name];
  const path = join(dir, name);
  const { size } = await stat(path);
  if (size !== expected.bytes) {
    throw new Error(`${name} is ${size} bytes, the manifest lists ${expected.bytes}; nothing was imported`);
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  const actual = hash.digest('hex');
  if (actual !== expected.sha256) {
    throw new Error(`${name} has sha256 ${actual}, the manifest lists ${expected.sha256}; nothing was imported`);
  }
}

/** Stream `url` to `path`, failing as soon as it passes `maxBytes`. */
async function download(url: URL, path: string, maxBytes: number, init: RequestInit = {}): Promise<void> {
  const res = await fetch(url, init);
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
  let bytes = 0;
  const cap = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) done(new Error(`${url} is larger than ${maxBytes} bytes`));
      else done(null, chunk);
    },
  });
  await pipeline(Readable.from(res.body as AsyncIterable<Uint8Array>), cap, createWriteStream(path, { flags: 'wx' }));
}

/** Download a published snapshot into `dir`: the manifest, then each file capped at its listed size. */
async function fetchSnapshot(source: string, dir: string): Promise<SnapshotManifest> {
  const base = new URL(source.endsWith('/') || source.endsWith('/manifest.json') ? source : `${source}/`);
  const manifestPath = join(dir, 'manifest.json');
  await download(new URL('manifest.json', base), manifestPath, MANIFEST_MAX_BYTES, {
    signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
  });
  const manifest = parseManifest(await readFile(manifestPath, 'utf8'));
  for (const name of FILES) {
    // The checksum covers the bytes as published; ask for them unencoded.
    await download(new URL(name, base), join(dir, name), manifest.files[name].bytes, {
      headers: { 'accept-encoding': 'identity' },
    });
  }
  return manifest;
}

function refuseNonEmpty(): void {
  const stored = storedCounts();
  if (stored.communities || stored.comments) {
    throw new Error(
      `${config.dbPath} already holds ${stored.communities} communities and ${stored.comments} comments. ` +
        'A snapshot is only imported into an empty database, so nothing this instance crawled is overwritten: ' +
        'stop the server, move the database file aside, and import again.',
    );
  }
}

export async function importSnapshot(
  source: string,
  blocklistSource: string = config.blocklistSource,
): Promise<ImportResult> {
  let blocklist: BlocklistEntry[] = [];
  if (blocklistSource) {
    try {
      blocklist = await loadBlocklist(blocklistSource);
    } catch (err) {
      throw new Error(`BLOCKLIST_SOURCE is set but could not be read, so nothing was imported: ${String(err)}`);
    }
  }
  // Checked again inside the transaction; this one only fails fast, before a download.
  refuseNonEmpty();

  const remote = /^https?:\/\//i.test(source);
  const tmp = remote ? await mkdtemp(join(tmpdir(), 'indexer-import-')) : undefined;
  try {
    let dir: string;
    let manifest: SnapshotManifest;
    if (tmp) {
      dir = tmp;
      manifest = await fetchSnapshot(source, tmp);
    } else {
      dir = basename(source) === 'manifest.json' ? dirname(resolve(source)) : resolve(source);
      manifest = parseManifest(await readFile(join(dir, 'manifest.json'), 'utf8'));
    }
    for (const name of FILES) await verifyFile(dir, name, manifest);

    const db = getDb();
    // IMMEDIATE takes the write lock up front, so a server already running on
    // this file cannot crawl rows in between the emptiness check and the inserts.
    db.exec('BEGIN IMMEDIATE');
    let result: ImportResult;
    try {
      refuseNonEmpty();
      const writer = snapshotWriter(blocklist);
      const counted = async (name: SnapshotFileName, row: (value: unknown, where: string) => void) => {
        let records = 0;
        for await (const { value, line } of jsonLines(join(dir, name))) {
          records++;
          row(value, `${name} line ${line}`);
        }
        if (records !== manifest.files[name].records) {
          throw new Error(`${name} holds ${records} records, the manifest lists ${manifest.files[name].records}`);
        }
        return records;
      };
      let skipped = 0;
      const communities = await counted('communities.jsonl.gz', (value, where) => {
        writer.community(parseCommunity(value, where));
      });
      const records = await counted('comments.jsonl.gz', (value, where) => {
        if (!writer.comment(parseComment(value, where))) skipped++;
      });
      result = { manifest, communities, comments: records - skipped, skipped };
      db.exec('COMMIT');
    } catch (err) {
      // SQLite may already have rolled back on its own (a full disk, say).
      if (db.inTransaction) db.exec('ROLLBACK');
      throw err;
    }
    // One large transaction leaves an equally large WAL; fold it into the file.
    db.pragma('wal_checkpoint(TRUNCATE)');
    return result;
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const source = process.argv[2];
  if (!source) {
    console.error('usage: node dist/import-snapshot.js <snapshot-dir-or-url>');
    process.exit(2);
  }
  const { manifest, communities, comments, skipped } = await importSnapshot(source);
  const created = new Date(manifest.created_at * 1000).toISOString();
  console.log(
    `[import] imported ${communities} communities and ${comments} comments into ${config.dbPath} ` +
      `from the ${manifest.site_name} snapshot of ${created}`,
  );
  if (skipped) console.warn(`[import] skipped ${skipped} mod-queue comments the snapshot should not have held`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[import]', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

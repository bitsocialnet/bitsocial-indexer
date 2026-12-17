import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

process.env.DB_PATH = ':memory:';
process.env.LOG_LEVEL = 'silent';
const { importSnapshot, parseManifest } = await import('./import-snapshot.js');
const { exportSnapshot, SNAPSHOT_FORMAT, SNAPSHOT_VERSION } = await import('./snapshot.js');
const { getDb, getThread, insertComments, searchPosts, setBlocklist, storedCounts, upsertCommunity } = await import(
  './db/index.js'
);
const { buildServer } = await import('./api/server.js');

const app = await buildServer();
const dir = mkdtempSync(join(tmpdir(), 'indexer-import-test-'));
test.after(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Back to a fresh database: no rows, no blocklist in memory. */
function wipe(): void {
  getDb().exec(
    'DELETE FROM comments; DELETE FROM comments_fts; DELETE FROM communities; DELETE FROM imported_takedowns; DELETE FROM crawl_queue;',
  );
  setBlocklist([]);
}

const get = async (url: string): Promise<unknown> => {
  const res = await app.inject({ method: 'GET', url });
  assert.equal(res.statusCode, 200, url);
  return res.json();
};

const THREADS = ['op', 'gone', 'old', 'flagged'];
const VIEWS = [
  ...THREADS.map((cid) => `/api/posts/${cid}`),
  '/api/communities',
  '/api/communities/snap.bso',
  '/api/posts?community=snap.bso&replies=true',
  '/api/search?q=body&replies=true&status=all',
  '/api/search?q=body&status=archived',
  '/api/health',
];

/**
 * The source instance: a live thread with every kind of tombstone, a thread
 * still live at export that will be gone by the mirror's first crawl, one the
 * source already saw disappear, and one flagged archived upstream.
 */
function seedSource(): void {
  upsertCommunity({ address: 'snap.bso', title: 'Snapshot board', description: 'desc', added_at: 100 });
  upsertCommunity({ address: 'quiet.bso', title: 'No posts yet', added_at: 200, safe_for_work: 1 });
  const at = (seen: number) => ({ first_seen_at: seen - 50, last_seen_at: seen });
  insertComments([
    { cid: 'op', community_address: 'snap.bso', post_cid: 'op', depth: 0, timestamp: 900, title: 'kept title', content: 'kept body', author_name: 'anon', author_address: 'addr-op', link: 'https://example.com/a.png', raw: JSON.stringify({ cid: 'op' }), upvote_count: 3, ...at(1000) },
    { cid: 'live', community_address: 'snap.bso', post_cid: 'op', parent_cid: 'op', depth: 1, timestamp: 901, content: 'live reply body', author_address: 'addr-live', nsfw: true, ...at(1000) },
    { cid: 'removed', community_address: 'snap.bso', post_cid: 'op', parent_cid: 'op', depth: 1, timestamp: 902, content: 'mod removed body', author_address: 'addr-removed', removed: true, mod_reason: 'rule 1', raw: JSON.stringify({ content: 'mod removed body' }), ...at(1000) },
    { cid: 'deleted', community_address: 'snap.bso', post_cid: 'op', parent_cid: 'op', depth: 1, timestamp: 903, content: 'author deleted body', deleted: true, ...at(1000) },
    { cid: 'taken', community_address: 'snap.bso', post_cid: 'op', parent_cid: 'op', depth: 1, timestamp: 904, content: 'takedown body', author_address: 'addr-taken', ...at(1000) },
    { cid: 'gone', community_address: 'snap.bso', post_cid: 'gone', depth: 0, timestamp: 800, title: 'gone title', content: 'gone body', ...at(1000) },
    { cid: 'gone-reply', community_address: 'snap.bso', post_cid: 'gone', parent_cid: 'gone', depth: 1, timestamp: 801, content: 'gone reply body', ...at(1000) },
    { cid: 'old', community_address: 'snap.bso', post_cid: 'old', depth: 0, timestamp: 400, title: 'old title', content: 'old body', ...at(500) },
    { cid: 'flagged', community_address: 'snap.bso', post_cid: 'flagged', depth: 0, timestamp: 950, content: 'flagged body', upstream_archived: true, ...at(1000) },
  ]);
  upsertCommunity({ address: 'snap.bso', last_indexed_at: 1000, last_complete_posts_crawl_at: 1000 });
  setBlocklist([{ cid: 'taken', scope: 'comment', reason: 'DMCA 1' }]);
}

seedSource();
const source: Record<string, unknown> = {};
for (const url of VIEWS) source[url] = await get(url);
const snapshot = join(dir, 'snapshot');
const sourceManifest = await exportSnapshot(snapshot, '');
// Taken with an extra takedown that only the source's blocklist file holds.
const fileBlocklist = join(dir, 'source-blocklist.json');
writeFileSync(fileBlocklist, JSON.stringify([{ cid: 'live', reason: 'DMCA file' }]));
const filed = join(dir, 'filed');
await exportSnapshot(filed, fileBlocklist);
wipe();

async function freshImport(from = snapshot, blocklist = ''): Promise<Awaited<ReturnType<typeof importSnapshot>>> {
  wipe();
  return importSnapshot(from, blocklist);
}

const stored = (cid: string) => getDb().prepare('SELECT * FROM comments WHERE cid = ?').get(cid) as Record<string, unknown>;
const reply = (cid: string) => getThread('op')?.replies.find((r) => r.cid === cid);
const found = (q: string) => searchPosts({ q, includeReplies: true, status: 'all' }).posts.map((p) => p.cid);

test('round trip: an imported snapshot serves the same threads, listings and search as its source', async () => {
  const result = await freshImport();
  assert.equal(result.communities, 2);
  assert.equal(result.comments, sourceManifest.files['comments.jsonl.gz'].records);
  assert.equal(result.skipped, 0);
  assert.equal(result.manifest.created_at, sourceManifest.created_at);
  for (const url of VIEWS) assert.deepEqual(await get(url), source[url], url);

  // Archive bookkeeping survives as stored, not only as served.
  const op = stored('op');
  assert.equal(op.first_seen_at, 950);
  assert.equal(op.last_seen_at, 1000);
  assert.equal(stored('live').nsfw, 1);
  assert.equal(stored('flagged').upstream_archived, 1);
  assert.equal(stored('removed').removed, 1);
  assert.equal(stored('deleted').deleted, 1);
  assert.equal(stored('taken').takedown, 1);
});

test('tombstones arrive redacted and nothing restores their content', async () => {
  await freshImport();
  for (const cid of ['removed', 'deleted', 'taken']) {
    const row = stored(cid);
    for (const field of ['title', 'content', 'link', 'thumbnail_url', 'author_address', 'author_name', 'raw']) {
      assert.equal(row[field], null, `${cid}.${field}`);
    }
  }
  assert.deepEqual(found('removed'), []);
  assert.deepEqual(found('takedown'), []);
});

test('a snapshot takedown is never lifted, while the operator blocklist still applies on top', async () => {
  await freshImport();
  // Server start without BLOCKLIST_SOURCE clears every operator takedown.
  setBlocklist([]);
  assert.equal(reply('taken')?.takedown, 1);
  assert.equal(reply('taken')?.takedown_reason, 'DMCA 1');

  setBlocklist([
    { cid: 'live', scope: 'comment', reason: 'mirror DMCA' },
    { cid: 'taken', scope: 'comment', reason: 'mirror reason' },
  ]);
  assert.equal(reply('live')?.takedown, 1);
  assert.equal(reply('live')?.content, null);
  assert.deepEqual(found('live'), []);
  assert.equal(reply('taken')?.takedown_reason, 'mirror reason');

  // The operator lifts both: their own takedown goes, the snapshot's stays.
  setBlocklist([]);
  assert.equal(reply('live')?.takedown, 0);
  assert.equal(reply('live')?.content, 'live reply body');
  assert.deepEqual(found('live'), ['live']);
  assert.equal(reply('taken')?.takedown, 1);
  assert.equal(reply('taken')?.takedown_reason, 'DMCA 1');

  // A re-crawl that still finds it upstream stores the content, but never serves it.
  insertComments([{ cid: 'taken', community_address: 'snap.bso', post_cid: 'op', parent_cid: 'op', depth: 1, timestamp: 904, content: 'upstream copy' }]);
  setBlocklist([]);
  assert.equal(reply('taken')?.takedown, 1);
  assert.equal(reply('taken')?.content, null);
  assert.deepEqual(found('upstream'), []);
});

test("a takedown the source applied from its blocklist file is permanent here too", async () => {
  await freshImport(filed);
  assert.equal(reply('live')?.takedown, 1);
  assert.equal(reply('live')?.takedown_reason, 'DMCA file');
  assert.equal(stored('live').content, null);
  setBlocklist([]);
  assert.equal(reply('live')?.takedown, 1);
});

test("the operator's BLOCKLIST_SOURCE is applied to the imported rows, reversibly", async () => {
  const mine = join(dir, 'mirror-blocklist.json');
  writeFileSync(mine, JSON.stringify([{ cid: 'live', reason: 'mirror DMCA' }, { cid: 'gone', scope: 'thread', reason: 'mirror thread' }]));
  await freshImport(snapshot, mine);
  assert.equal(reply('live')?.takedown_reason, 'mirror DMCA');
  assert.equal(getThread('gone')?.post.takedown, 1);
  assert.equal(getThread('gone')?.replies[0]?.takedown_reason, 'mirror thread');
  assert.deepEqual(found('gone'), []);
  assert.equal(reply('taken')?.takedown_reason, 'DMCA 1');

  // Operator takedowns keep the content, so dropping the entries restores it.
  setBlocklist([]);
  assert.equal(reply('live')?.content, 'live reply body');
  assert.deepEqual(found('gone').sort(), ['gone', 'gone-reply']);
  assert.equal(reply('taken')?.takedown, 1);
});

test('threads gone upstream stay archived after the first complete crawl here', async () => {
  await freshImport();
  const archived = (cid: string) => getThread(cid)?.post.archived;
  assert.equal(archived('op'), 0);
  assert.equal(archived('gone'), 0, 'still live when the source exported it');
  assert.equal(archived('old'), 1, 'the source had already seen it disappear');
  assert.equal(archived('flagged'), 1);

  // This instance's first complete crawl finds only the live thread.
  insertComments([
    { cid: 'op', community_address: 'snap.bso', post_cid: 'op', depth: 0, timestamp: 900, title: 'kept title', content: 'kept body', last_seen_at: 2000 },
    { cid: 'live', community_address: 'snap.bso', post_cid: 'op', parent_cid: 'op', depth: 1, timestamp: 901, content: 'live reply body', last_seen_at: 2000 },
  ]);
  upsertCommunity({ address: 'snap.bso', last_indexed_at: 2000, last_complete_posts_crawl_at: 2000 });

  assert.equal(archived('op'), 0);
  assert.equal(archived('gone'), 1);
  assert.equal(getThread('gone')?.replies[0]?.archived, 1);
  assert.equal(archived('old'), 1);
  assert.equal(archived('flagged'), 1);
  assert.equal(stored('op').first_seen_at, 950, 'the first sighting is still the source one');
  const archivedSearch = searchPosts({ q: 'body', status: 'archived' }).posts.map((p) => p.cid);
  assert.deepEqual(archivedSearch.sort(), ['flagged', 'gone', 'old']);
});

test('a database that already holds anything is refused untouched', async () => {
  wipe();
  upsertCommunity({ address: 'crawled.bso', added_at: 5 });
  await assert.rejects(importSnapshot(snapshot, ''), /only imported into an empty database/);
  assert.deepEqual(storedCounts(), { communities: 1, comments: 0 });

  wipe();
  insertComments([{ cid: 'mine', community_address: 'crawled.bso', post_cid: 'mine', depth: 0, timestamp: 1, content: 'crawled here' }]);
  await assert.rejects(importSnapshot(snapshot, ''), /already holds 0 communities and 1 comments/);
  assert.equal(stored('mine').content, 'crawled here');
  assert.deepEqual(storedCounts(), { communities: 0, comments: 1 });
});

test('a tampered file is rejected before anything is written', async () => {
  const tampered = join(dir, 'tampered');
  cpSync(snapshot, tampered, { recursive: true });
  const path = join(tampered, 'comments.jsonl.gz');
  const bytes = readFileSync(path);
  const middle = Math.floor(bytes.length / 2);
  bytes[middle] = bytes[middle]! ^ 0xff;
  writeFileSync(path, bytes);
  wipe();
  await assert.rejects(importSnapshot(tampered, ''), /comments\.jsonl\.gz has sha256 [0-9a-f]{64}, the manifest lists/);
  assert.deepEqual(storedCounts(), { communities: 0, comments: 0 });

  writeFileSync(path, Buffer.concat([readFileSync(join(snapshot, 'comments.jsonl.gz')), Buffer.from([0])]));
  await assert.rejects(importSnapshot(tampered, ''), /comments\.jsonl\.gz is \d+ bytes, the manifest lists/);
  assert.deepEqual(storedCounts(), { communities: 0, comments: 0 });
});

test('anything but a version 1 bitsocial-indexer snapshot is refused', async () => {
  const manifest = JSON.parse(readFileSync(join(snapshot, 'manifest.json'), 'utf8')) as Record<string, unknown>;
  const variant = (name: string, patch: Record<string, unknown>) => {
    const out = join(dir, name);
    cpSync(snapshot, out, { recursive: true });
    writeFileSync(join(out, 'manifest.json'), JSON.stringify({ ...manifest, ...patch }));
    return out;
  };
  wipe();
  await assert.rejects(importSnapshot(variant('other-format', { format: 'something-else' }), ''), /not a bitsocial-indexer snapshot: manifest format is "something-else"/);
  await assert.rejects(importSnapshot(variant('v2', { version: 2 }), ''), /unsupported snapshot version 2; this indexer reads version 1/);
  await assert.rejects(importSnapshot(variant('no-files', { files: {} }), ''), /does not list communities\.jsonl\.gz/);
  await assert.rejects(importSnapshot(variant('no-date', { created_at: undefined }), ''), /no valid created_at: undefined/);
  await assert.rejects(importSnapshot(variant('bad-date', { created_at: 1e20 }), ''), /no valid created_at: 100000000000000000000/);
  assert.deepEqual(storedCounts(), { communities: 0, comments: 0 });
  assert.throws(() => parseManifest('{ nope'), /not valid JSON/);
  assert.throws(() => parseManifest('[]'), /not a bitsocial-indexer snapshot/);
});

// ── hand-made snapshots ──────────────────────────────────────────────────────

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function writeSnapshot(name: string, communities: unknown[], comments: unknown[], patch?: (m: { files: Record<string, { records: number; bytes: number; sha256: string }> }) => void): string {
  const out = join(dir, name);
  mkdirSync(out);
  const files: Record<string, { records: number; bytes: number; sha256: string }> = {};
  for (const [file, rows] of [['communities.jsonl.gz', communities], ['comments.jsonl.gz', comments]] as const) {
    const gz = gzipSync(rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    writeFileSync(join(out, file), gz);
    files[file] = { records: rows.length, bytes: gz.length, sha256: sha256(gz) };
  }
  const manifest = { format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, created_at: 1, site_name: 'Hand', site_url: 'http://hand.test', blocklist_file_applied: false, files };
  patch?.(manifest);
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest));
  return out;
}

const community = { address: 'hand.bso', title: 'Hand', description: null, added_at: 1, last_indexed_at: 1, last_complete_posts_crawl_at: 1, safe_for_work: null, nsfw: 0, post_count: 1, last_activity_at: 1 };
const comment = (cid: string, extra: Record<string, unknown> = {}) => ({
  cid, community_address: 'hand.bso', post_cid: 'hop', parent_cid: 'hop', depth: 1, timestamp: 1,
  author_address: 'addr', author_name: 'name', title: null, content: 'visible words', link: null, thumbnail_url: null,
  upvote_count: 0, downvote_count: 0, reply_count: 0, raw: null, indexed_at: 1, removed_at: null,
  first_seen_at: 1, last_seen_at: 1, pending_approval: 0, removed: 0, deleted: 0, mod_reason: null,
  upstream_archived: 0, nsfw: 0, takedown: 0, takedown_reason: null, archived: 0, ...extra,
});

test('a tombstone that carries content in the file is stored redacted, and mod-queue rows are skipped', async () => {
  const leaked = { content: 'leaked secret', title: 'leaked title', author_address: 'leaked-addr', link: 'https://leak.test', raw: JSON.stringify({ content: 'leaked secret' }) };
  const out = writeSnapshot('leaky', [community], [
    comment('hop', { parent_cid: null, depth: 0, title: 'hand post' }),
    comment('leaky-removed', { removed: 1, ...leaked }),
    comment('leaky-takedown', { takedown: 1, takedown_reason: 'court', ...leaked }),
    comment('queued', { pending_approval: 1, content: 'queued secret' }),
  ]);
  wipe();
  const result = await importSnapshot(out, '');
  assert.equal(result.comments, 3);
  assert.equal(result.skipped, 1);
  for (const cid of ['leaky-removed', 'leaky-takedown']) {
    const row = stored(cid);
    for (const field of ['title', 'content', 'link', 'author_address', 'author_name', 'raw']) assert.equal(row[field], null, `${cid}.${field}`);
  }
  assert.equal(stored('queued'), undefined);
  assert.deepEqual(found('leaked'), []);
  assert.deepEqual(found('queued'), []);
  setBlocklist([]);
  assert.equal(stored('leaky-takedown').takedown, 1);
});

test('a record count or row that does not match rolls the whole import back', async () => {
  wipe();
  const short = writeSnapshot('short', [community], [comment('hop', { parent_cid: null, depth: 0 })], (m) => {
    m.files['comments.jsonl.gz']!.records = 2;
  });
  await assert.rejects(importSnapshot(short, ''), /comments\.jsonl\.gz holds 1 records, the manifest lists 2/);
  assert.deepEqual(storedCounts(), { communities: 0, comments: 0 });

  const bad = writeSnapshot('bad-row', [community], [comment('hop', { parent_cid: null, depth: 0 }), comment('x', { depth: 'one' })]);
  await assert.rejects(importSnapshot(bad, ''), /comments\.jsonl\.gz line 2: "depth" must be a number/);
  assert.deepEqual(storedCounts(), { communities: 0, comments: 0 });
});

test('an unreadable BLOCKLIST_SOURCE aborts before anything is written', async () => {
  wipe();
  await assert.rejects(importSnapshot(snapshot, join(dir, 'missing.json')), /BLOCKLIST_SOURCE is set but could not be read/);
  assert.deepEqual(storedCounts(), { communities: 0, comments: 0 });
});

test('a snapshot is imported over http(s), each file capped at its listed size', async () => {
  const oversize = writeSnapshot('oversize', [community], [comment('hop', { parent_cid: null, depth: 0 })], (m) => {
    m.files['comments.jsonl.gz']!.bytes -= 1;
  });
  const server = createServer((req, res) => {
    const path = join(dir, decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname));
    readFile(path).then(
      (body) => res.writeHead(200).end(body),
      () => res.writeHead(404).end(),
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith('indexer-import-') && !name.startsWith('indexer-import-test-'));
  const before = leftovers().length;
  try {
    for (const url of [`${base}/snapshot/`, `${base}/snapshot`, `${base}/snapshot/manifest.json`]) {
      wipe();
      const result = await importSnapshot(url, '');
      assert.equal(result.comments, sourceManifest.files['comments.jsonl.gz'].records, url);
      assert.deepEqual(await get('/api/posts/op'), source['/api/posts/op']);
    }
    wipe();
    await assert.rejects(importSnapshot(`${base}/oversize/`, ''), /comments\.jsonl\.gz is larger than \d+ bytes/);
    await assert.rejects(importSnapshot(`${base}/nowhere/`, ''), /HTTP 404/);
    assert.deepEqual(storedCounts(), { communities: 0, comments: 0 });
    assert.equal(leftovers().length, before, 'downloads are removed afterwards');
  } finally {
    server.close();
  }
});

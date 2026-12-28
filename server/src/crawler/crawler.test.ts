import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.DB_PATH = ':memory:';
const {
  CrawlTimeoutError,
  collectFromPages,
  directoryListSource,
  mapComment,
  parseCommunityEntry,
  parseDirectoryDefaults,
  readSafeForWork,
  reloadCommunities,
  resolveCommunities,
  resolveDirectorySafeForWork,
  runWithConcurrency,
  tick,
  withTimeout,
} = await import('./crawler.js');
const { dequeue, enqueue, queued } = await import('./queue.js');
const { setPkcClientForTest } = await import('../pkc/client.js');
const { getCommunity, getDb, getThread, insertComments, upsertCommunity } = await import('../db/index.js');
const { config } = await import('../config.js');

const ADDRESS = 'test.bso';

test('mapComment maps a plain page comment with no moderation flags', () => {
  const row = mapComment({ cid: 'c1', timestamp: 123, title: 't', content: 'b' }, ADDRESS, 999);
  assert.ok(row);
  assert.equal(row.cid, 'c1');
  assert.equal(row.community_address, ADDRESS);
  assert.equal(row.post_cid, 'c1');
  assert.equal(row.first_seen_at, 999);
  assert.equal(row.last_seen_at, 999);
  assert.equal(row.pending_approval, false);
  assert.equal(row.removed, false);
  assert.equal(row.deleted, false);
  assert.equal(row.upstream_archived, undefined);
});

test('mapComment picks up pendingApproval flattened on the comment', () => {
  const row = mapComment({ cid: 'c2', timestamp: 1, pendingApproval: true }, ADDRESS);
  assert.equal(row?.pending_approval, true);
});

test('mapComment picks up pendingApproval from the raw CommentUpdate', () => {
  const row = mapComment({ cid: 'c3', timestamp: 1, raw: { commentUpdate: { pendingApproval: true } } }, ADDRESS);
  assert.equal(row?.pending_approval, true);
});

test('mapComment picks up removed + reason from the CommentUpdate', () => {
  const row = mapComment({ cid: 'c4', timestamp: 1, raw: { commentUpdate: { removed: true, reason: 'off-topic' } } }, ADDRESS);
  assert.equal(row?.removed, true);
  assert.equal(row?.mod_reason, 'off-topic');
});

test('mapComment picks up an author delete from the CommentUpdate edit', () => {
  const flattened = mapComment({ cid: 'c5', timestamp: 1, deleted: true }, ADDRESS);
  assert.equal(flattened?.deleted, true);
  const nested = mapComment({ cid: 'c6', timestamp: 1, raw: { commentUpdate: { edit: { deleted: true } } } }, ADDRESS);
  assert.equal(nested?.deleted, true);
});

test('mapComment picks up the upstream archived flag', () => {
  const row = mapComment({ cid: 'c7', timestamp: 1, raw: { commentUpdate: { archived: true } } }, ADDRESS);
  assert.equal(row?.upstream_archived, true);
});

test('mapComment preserves explicit unarchive separately from an unknown flag', () => {
  assert.equal(mapComment({ cid: 'unarchive-1', archived: false, raw: { commentUpdate: { archived: true } } }, ADDRESS)?.upstream_archived, false);
  assert.equal(mapComment({ cid: 'unarchive-2', raw: { commentUpdate: { archived: false } } }, ADDRESS)?.upstream_archived, false);
  assert.equal(mapComment({ cid: 'unarchive-3', archived: 'false' }, ADDRESS)?.upstream_archived, undefined);
});

test('mapComment returns null without a cid', () => {
  assert.equal(mapComment({}, ADDRESS), null);
});

test('mapComment reads nsfw off the flattened comment and the CommentUpdate', () => {
  assert.equal(mapComment({ cid: 'n1', timestamp: 1 }, ADDRESS)?.nsfw, false);
  assert.equal(mapComment({ cid: 'n2', timestamp: 1, nsfw: true }, ADDRESS)?.nsfw, true);
  assert.equal(mapComment({ cid: 'n3', timestamp: 1, raw: { commentUpdate: { nsfw: true } } }, ADDRESS)?.nsfw, true);
  assert.equal(
    mapComment({ cid: 'n4', timestamp: 1, raw: { commentUpdate: { edit: { nsfw: true } } } }, ADDRESS)?.nsfw,
    true,
  );
});

test('mapComment keeps an explicit nsfw:false from outranking a stale update', () => {
  // pkc-js already resolved commentUpdate → edit → comment onto the flat field,
  // so a flat `false` is a verdict, not a missing value.
  const row = mapComment({ cid: 'n5', timestamp: 1, nsfw: false, raw: { commentUpdate: { nsfw: true } } }, ADDRESS);
  assert.equal(row?.nsfw, false);
});

test('parseCommunityEntry accepts a bare address or an object carrying one', () => {
  assert.equal(parseCommunityEntry(' art.bso '), 'art.bso');
  assert.equal(parseCommunityEntry({ address: 'art.bso', title: 'Art' }), 'art.bso');
  // A directory board entry: extra fields are ignored, the address is all we take.
  assert.equal(parseCommunityEntry({ address: 'flash-posting.bso', publicKey: '12D3Koo', score: 4 }), 'flash-posting.bso');
});

test('parseCommunityEntry rejects unusable entries', () => {
  assert.equal(parseCommunityEntry({ address: '   ' }), null);
  assert.equal(parseCommunityEntry(''), null);
  assert.equal(parseCommunityEntry({ title: 'no address' }), null);
  assert.equal(parseCommunityEntry(null), null);
});

// ── features.safeForWork ─────────────────────────────────────────────────────

test('readSafeForWork keeps the protocol flag three-state', () => {
  assert.equal(readSafeForWork({ features: { safeForWork: true } }), 1);
  assert.equal(readSafeForWork({ features: { safeForWork: false } }), 0);
  assert.equal(readSafeForWork({ features: {} }), null, 'a community with other features but not this one');
  assert.equal(readSafeForWork({}), null, 'no features object at all');
  assert.equal(readSafeForWork(undefined), null);
});

test('readSafeForWork treats a non-boolean value as undeclared, never as true', () => {
  // pkc-js types the field z.boolean().optional() with no default, so anything
  // that is not a boolean is a malformed record, not a declaration.
  assert.equal(readSafeForWork({ features: { safeForWork: 'false' } }), null);
  assert.equal(readSafeForWork({ features: { safeForWork: 0 } }), null);
  assert.equal(readSafeForWork({ features: { safeForWork: null } }), null);
});

// ── directory-level safeForWork ──────────────────────────────────────────────

test('directoryListSource points at the defaults file’s sibling for a code', () => {
  assert.equal(
    directoryListSource(
      'https://raw.githubusercontent.com/bitsocialnet/lists/master/5chan-directories/5chan-directories-defaults.json',
      'f',
    ),
    'https://raw.githubusercontent.com/bitsocialnet/lists/master/5chan-directories/5chan-f-directory.json',
  );
  assert.equal(
    directoryListSource('/config/seedit-directories/seedit-directories-defaults.json', 'memes'),
    '/config/seedit-directories/seedit-memes-directory.json',
  );
  assert.equal(directoryListSource('5chan-directories-defaults.json', 'b'), '5chan-b-directory.json');
});

test('directoryListSource refuses a source that is not a defaults file', () => {
  assert.equal(directoryListSource('/config/communities.json', 'f'), null);
  assert.equal(directoryListSource('', 'f'), null);
});

test('parseDirectoryDefaults reads features.safeForWork per directory code', () => {
  const defaults = parseDirectoryDefaults({
    directories: {
      '3': { directoryCode: '3', features: { safeForWork: true, noSpoilers: true } },
      f: { directoryCode: 'f', features: { safeForWork: false } },
      // Stated as something other than a boolean, or not stated at all: no verdict.
      q: { directoryCode: 'q', features: { safeForWork: 'false' } },
      trash: { directoryCode: 'trash', features: { postsPerPage: 15 } },
      bare: { directoryCode: 'bare' },
    },
  });
  assert.deepEqual([...defaults], [['3', true], ['f', false]]);
});

test('parseDirectoryDefaults survives a file that is not a defaults file', () => {
  for (const data of [null, [], {}, { directories: 'nope' }, { directories: { f: null } }]) {
    assert.equal(parseDirectoryDefaults(data).size, 0);
  }
});

test('resolveDirectorySafeForWork joins the defaults onto every listed address', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'indexer-directories-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, data: unknown) => writeFileSync(join(dir, name), JSON.stringify(data));
  const defaults = join(dir, '5chan-directories-defaults.json');

  write('5chan-directories-defaults.json', {
    directories: {
      f: { directoryCode: 'f', features: { safeForWork: false } },
      '3': { directoryCode: '3', features: { safeForWork: true } },
      // A code whose sibling list is missing must not sink the others.
      gone: { directoryCode: 'gone', features: { safeForWork: false } },
      // A directory that states nothing contributes nothing, list or no list.
      trash: { directoryCode: 'trash', features: {} },
    },
  });
  write('5chan-f-directory.json', { boards: [{ address: 'flash-posting.bso' }, { address: 'flash-two.bso' }] });
  write('5chan-3-directory.json', { boards: [{ address: '3dcg.bso' }] });
  write('5chan-trash-directory.json', { boards: [{ address: 'off-topic.bso' }] });

  const read = await resolveDirectorySafeForWork(defaults);
  assert.deepEqual(
    read?.entries.sort((a, b) => a.address.localeCompare(b.address)),
    [
      { address: '3dcg.bso', safeForWork: true },
      { address: 'flash-posting.bso', safeForWork: false },
      { address: 'flash-two.bso', safeForWork: false },
    ],
  );
  // Waiting for a list that does not exist would keep every stored NSFW flag
  // from being lowered for good, not just the ones that directory set.
  assert.equal(read?.complete, true, 'a list that does not exist is an empty directory, not a failed read');
});

test('resolveDirectorySafeForWork over HTTP: a 404 list is empty, any other failure leaves the read incomplete', async () => {
  const lists = { boards: [{ address: 'flash-posting.bso' }] };
  const routes: Record<string, [number, unknown]> = {
    '/answered/5chan-directories-defaults.json': [
      200,
      { directories: { f: { features: { safeForWork: false } }, gone: { features: { safeForWork: false } } } },
    ],
    '/answered/5chan-f-directory.json': [200, lists],
    // /answered/5chan-gone-directory.json is not served: 404.
    '/outage/5chan-directories-defaults.json': [
      200,
      { directories: { f: { features: { safeForWork: false } }, busy: { features: { safeForWork: false } } } },
    ],
    '/outage/5chan-f-directory.json': [200, lists],
    '/outage/5chan-busy-directory.json': [503, { error: 'try again later' }],
  };
  const server = createServer((req, res) => {
    const [status, body] = routes[req.url ?? ''] ?? [404, { error: 'not found' }];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const flash = [{ address: 'flash-posting.bso', safeForWork: false }];
    assert.deepEqual(await resolveDirectorySafeForWork(`${base}/answered/5chan-directories-defaults.json`), {
      entries: flash,
      complete: true,
    });
    assert.deepEqual(await resolveDirectorySafeForWork(`${base}/outage/5chan-directories-defaults.json`), {
      entries: flash,
      complete: false,
    });
    // The defaults file is the operator's own setting: without it nothing is
    // known, so even a 404 there is no answer, retried and logged.
    assert.equal(await resolveDirectorySafeForWork(`${base}/missing/5chan-directories-defaults.json`), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('resolveDirectorySafeForWork also reads the seedit `communities` shape', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'indexer-directories-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'seedit-directories-defaults.json'),
    JSON.stringify({ directories: { memes: { directoryCode: 'memes', features: { safeForWork: true } } } }),
  );
  writeFileSync(
    join(dir, 'seedit-memes-directory.json'),
    JSON.stringify({ directoryCode: 'memes', communities: [{ address: 'memes.bso', publicKey: '12D3Koo' }] }),
  );

  assert.deepEqual(await resolveDirectorySafeForWork(join(dir, 'seedit-directories-defaults.json')), {
    entries: [{ address: 'memes.bso', safeForWork: true }],
    complete: true,
  });
});

test('resolveDirectorySafeForWork: unconfigured is an empty directory, unreadable is no answer', async () => {
  assert.deepEqual(await resolveDirectorySafeForWork(''), { entries: [], complete: true });
  assert.equal(await resolveDirectorySafeForWork('/nonexistent/5chan-directories-defaults.json'), null);
});

test('mapComment groups legacy publications under the configured canonical address', () => {
  const row = mapComment({ cid: 'legacy-1', communityAddress: 'test.eth', timestamp: 1 }, ADDRESS);
  assert.equal(row?.community_address, ADDRESS);
});

test('runWithConcurrency processes every item without exceeding its worker cap', async () => {
  let active = 0;
  let peak = 0;
  const completed: number[] = [];

  await runWithConcurrency([1, 2, 3, 4, 5, 6], 3, async (item) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    completed.push(item);
    active--;
  });

  assert.equal(peak, 3);
  assert.deepEqual(completed.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
});

test('runWithConcurrency clamps invalid limits to one worker', async () => {
  let active = 0;
  let peak = 0;

  await runWithConcurrency([1, 2], 0, async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
  });

  assert.equal(peak, 1);
});

test('withTimeout rejects a hung crawl with a typed timeout error', async () => {
  await assert.rejects(
    withTimeout(new Promise<never>(() => {}), 5, 'test.bso crawl'),
    (err) => err instanceof CrawlTimeoutError && err.message === 'test.bso crawl exceeded 5ms',
  );
});

test('a crawl pass retires the PKC client it used; an idle pass leaves the cache alone', async () => {
  let destroyed = 0;
  setPkcClientForTest(
    Promise.resolve({
      getCommunity: async () => ({
        title: 'Recycle',
        posts: { pages: { new: { comments: [{ cid: 'recycle-p1', timestamp: 1, content: 'hello' }] } } },
      }),
      getComment: async () => ({}),
      destroy: async () => {
        destroyed++;
      },
    }),
  );
  enqueue(ADDRESS);

  await tick();
  assert.equal(destroyed, 1, 'the client that served the pass is destroyed once the pass ends');
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM comments WHERE cid = ?').get('recycle-p1') as { n: number };
  assert.equal(row.n, 1, 'the pass still indexed what it crawled');

  // The community is not due again until the interval elapses, so this pass
  // crawls nothing and must not touch the client cache.
  await tick();
  assert.equal(destroyed, 1);
  setPkcClientForTest(null);
});

test('post collection prefers new across preloaded pages and page CIDs', async () => {
  const calls: string[] = [];
  const result = await collectFromPages({
    pages: { topDay: { comments: [{ cid: 'filtered' }] }, hot: { comments: [{ cid: 'preloaded-hot' }] } },
    pageCids: { new: 'new-page' },
    getPage: async ({ cid }: { cid: string }) => {
      calls.push(cid);
      return { comments: [{ cid: 'new-post' }] };
    },
  }, 2, new Set());
  assert.deepEqual(calls, ['new-page']);
  assert.deepEqual(result.comments.map((c) => c.cid), ['new-post']);
  assert.equal(result.complete, true);
});

test('collection respects the page cap without fetching one extra and recognizes exhaustion at the cap', async () => {
  const calls: string[] = [];
  let terminal = false;
  const pages = {
    pages: { new: { comments: [{ cid: 'first-post' }], nextCid: 'second-page' } },
    getPage: async ({ cid }: { cid: string }) => {
      calls.push(cid);
      return { comments: [{ cid: 'second-post' }], ...(terminal ? {} : { nextCid: 'third-page' }) };
    },
  };
  const bounded = await collectFromPages(pages, 2, new Set());
  assert.equal(bounded.complete, false);
  assert.deepEqual(calls, ['second-page']);
  assert.equal(bounded.comments.length, 2);
  terminal = true;
  calls.length = 0;
  const complete = await collectFromPages(pages, 2, new Set());
  assert.equal(complete.complete, true);
  assert.deepEqual(calls, ['second-page']);
  calls.length = 0;
  await collectFromPages({ pageCids: { new: 'first-page' }, getPage: pages.getPage }, 0, new Set());
  assert.deepEqual(calls, [], 'a zero-page limit also avoids the first fetch');
});

test('only exhausted recognized all-time chains certify completeness', async () => {
  for (const sort of ['new', 'hot', 'active', 'topAll', 'topDay', 'topWeek', 'unknown']) {
    const result = await collectFromPages({ pages: { [sort]: { comments: [] } } }, 2, new Set());
    assert.equal(result.complete, ['new', 'hot', 'active', 'topAll'].includes(sort), sort);
  }
  for (const pages of [
    undefined,
    {},
    { pageCids: { new: 'missing-getter' } },
    { pageCids: { new: 'missing-page' }, getPage: async () => undefined },
    { pages: { new: {} } },
    { pages: { new: { comments: [{}] } } },
    { pages: { new: { comments: [], nextCid: 'missing-next-getter' } } },
  ]) {
    assert.equal((await collectFromPages(pages, 2, new Set())).complete, false);
  }
  await assert.rejects(collectFromPages({ pageCids: { new: 'failure' }, getPage: async () => { throw new Error('fetch failed'); } }, 2, new Set()), /fetch failed/);
});

async function crawlFixture(address: string, community: unknown): Promise<void> {
  setPkcClientForTest(Promise.resolve({
    getCommunity: async () => community,
    getComment: async () => ({}),
    destroy: async () => {},
  }));
  enqueue(address);
  await tick();
}

test('crawler advances the watermark only for complete OP chains or resolved empty communities', async () => {
  const fixtures = [
    { community: { posts: { pages: { new: { comments: [{ cid: 'complete-fixture-op', depth: 0 }] } } } }, complete: true },
    { community: { posts: { pages: { new: { comments: [], nextCid: 'not-fetched' } } } }, complete: false },
    { community: { posts: { pages: { topDay: { comments: [] } } } }, complete: false },
    { community: { posts: { pages: { new: { comments: [{ cid: 'not-an-op', depth: 1, parentCid: 'root' }] } } } }, complete: false },
    { community: { raw: { communityIpfs: { updatedAt: 1, signature: { signature: 'verified-by-pkc' } } }, posts: { pages: {}, pageCids: {} } }, complete: true },
    { community: {}, complete: false },
    { community: { posts: { pages: {}, pageCids: {} } }, complete: false },
    { community: { raw: { communityIpfs: {} } }, complete: false },
    { community: { raw: { communityIpfs: { updatedAt: 1, signature: {}, posts: {} } } }, complete: false },
  ];
  for (const [i, fixture] of fixtures.entries()) {
    const address = `crawl-fixture-${i}.bso`;
    const cid = `old-fixture-${i}`;
    upsertCommunity({ address, last_indexed_at: 100 });
    insertComments([{ cid, post_cid: cid, community_address: address, depth: 0, timestamp: 1, last_seen_at: 1 }]);
    await crawlFixture(address, fixture.community);
    const community = getCommunity(address);
    assert.ok(community?.last_indexed_at);
    assert.equal(community.last_complete_posts_crawl_at !== null, fixture.complete, address);
    assert.equal(getThread(cid)?.post.archived, Number(fixture.complete), address);
  }
});

test('failed reply fetches do not certify a new complete post crawl', async () => {
  const address = 'failed-replies.bso';
  upsertCommunity({ address, last_complete_posts_crawl_at: 1 });
  await crawlFixture(address, {
    posts: { pages: { new: { comments: [{
      cid: 'failed-replies-op',
      replies: { pageCids: { new: 'reply-page' }, getPage: async () => { throw new Error('reply page failed'); } },
    }] } } },
  });
  assert.equal(getCommunity(address)?.last_complete_posts_crawl_at, 1);
  assert.equal(getThread('failed-replies-op'), null, 'failed passes do not partially ingest');
});

test('a timed-out crawl resolving late cannot ingest or certify completeness', async () => {
  const address = 'late-crawl.bso';
  const timeout = config.crawlTimeoutMs;
  let resolveCommunity!: (value: unknown) => void;
  const community = new Promise<unknown>((resolve) => { resolveCommunity = resolve; });
  Object.defineProperty(config, 'crawlTimeoutMs', { value: 5 });
  try {
    upsertCommunity({ address, last_complete_posts_crawl_at: 1 });
    setPkcClientForTest(Promise.resolve({ getCommunity: () => community, getComment: async () => ({}), destroy: async () => {} }));
    enqueue(address);
    await tick();
    resolveCommunity({ posts: { pages: { new: { comments: [{ cid: 'late-op' }] } } } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(getCommunity(address)?.last_complete_posts_crawl_at, 1);
    assert.equal(getThread('late-op'), null);
  } finally {
    Object.defineProperty(config, 'crawlTimeoutMs', { value: timeout });
    setPkcClientForTest(null);
  }
});

// Last in the file: a reload unschedules every community the list does not
// name, including the ones the tests above enqueued.
test('reloading COMMUNITIES_SOURCE schedules added communities and stops crawling dropped ones', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'indexer-communities-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'communities.json');
  const write = (data: unknown) => writeFileSync(source, typeof data === 'string' ? data : JSON.stringify(data));
  const schedule = () => queued().sort();

  write({ communities: [{ address: 'keep.bso' }, { address: 'drop.bso' }] });
  await reloadCommunities(source);
  assert.deepEqual(schedule(), ['drop.bso', 'keep.bso']);
  insertComments([{ cid: 'drop-op', community_address: 'drop.bso', post_cid: 'drop-op', depth: 0, timestamp: 1 }]);

  write(['keep.bso', 'new.bso']);
  await reloadCommunities(source);
  assert.deepEqual(schedule(), ['keep.bso', 'new.bso']);
  assert.ok(getCommunity('new.bso'), 'an added community is listed before its first crawl');
  assert.equal(getCommunity('drop.bso')?.post_count, 1, 'a dropped community keeps its archive');

  // None of these is a list, so none of them may empty the schedule.
  // Nor is a nonempty list none of whose entries carries an address.
  for (const broken of ['{ not json', '{"error":"warming up"}', 'null', '[{"name":"foo"}]', '{"boards":[""]}']) {
    write(broken);
    assert.equal(await resolveCommunities(source), null);
    await reloadCommunities(source);
    assert.deepEqual(schedule(), ['keep.bso', 'new.bso'], `unchanged after ${broken}`);
  }
  rmSync(source);
  await reloadCommunities(source);
  assert.deepEqual(schedule(), ['keep.bso', 'new.bso'], 'unchanged while the file is missing');

  // Unusable entries beside usable ones are skipped, as before.
  write(['keep.bso', { name: 'no-address' }, 'new.bso']);
  await reloadCommunities(source);
  assert.deepEqual(schedule(), ['keep.bso', 'new.bso']);

  // A real empty list is a list.
  write({ boards: [] });
  await reloadCommunities(source);
  assert.deepEqual(schedule(), []);
});

test('an HTTP error from COMMUNITIES_SOURCE is a failed read, even with a JSON body', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ communities: [] }, { status: 503 });
  try {
    assert.equal(await resolveCommunities('https://discovery.example/api/communities'), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a pass skips a community a reload dropped after the pass built its batch', async () => {
  const concurrency = config.crawlConcurrency;
  Object.defineProperty(config, 'crawlConcurrency', { value: 1 });
  const crawled: string[] = [];
  setPkcClientForTest(
    Promise.resolve({
      getCommunity: async (address: string) => {
        crawled.push(address);
        // A reload lands mid-pass and drops whichever community is still waiting.
        for (const other of ['first.bso', 'waiting.bso']) if (other !== address) dequeue(other);
        return { posts: { pages: { new: { comments: [] } } } };
      },
      getComment: async () => ({}),
      destroy: async () => {},
    }),
  );
  try {
    enqueue('first.bso');
    enqueue('waiting.bso');
    await tick();
    assert.equal(crawled.length, 1, `crawled ${crawled.join(', ')}`);
    assert.deepEqual(queued(), crawled);
  } finally {
    Object.defineProperty(config, 'crawlConcurrency', { value: concurrency });
    setPkcClientForTest(null);
  }
});

const queueRow = (address: string) =>
  getDb().prepare('SELECT status, last_error FROM crawl_queue WHERE community_address = ?').get(address) as
    | { status: string; last_error: string | null }
    | undefined;

test('a community crawled in one pass is due again at the next tick, one interval after the pass began', async (t) => {
  for (const address of queued()) dequeue(address);
  const passStart = 1_700_000_000_000;
  let now = passStart;
  t.mock.method(Date, 'now', () => now);
  const crawled: string[] = [];
  // A pass recycles its client, so each pass gets a fresh one.
  const install = () =>
    setPkcClientForTest(
      Promise.resolve({
        getCommunity: async (address: string) => {
          crawled.push(address);
          // A crawl takes a few seconds, so it settles well after the tick began.
          now += 3_000;
          if (address === 'cadence-failing.bso') throw new Error('daemon said no');
          return { posts: { pages: { new: { comments: [] } } } };
        },
        getComment: async () => ({}),
        destroy: async () => {},
      }),
    );
  try {
    enqueue('cadence-ok.bso');
    enqueue('cadence-failing.bso');
    install();
    await tick();
    assert.equal(crawled.length, 2);
    assert.equal(queueRow('cadence-failing.bso')?.status, 'failed');

    // The interval timer fires next one interval after this pass began.
    now = passStart + config.crawlIntervalMs;
    install();
    await tick();
    assert.deepEqual(
      crawled.sort(),
      ['cadence-failing.bso', 'cadence-failing.bso', 'cadence-ok.bso', 'cadence-ok.bso'],
      'both communities are refreshed at the next tick, not the one after it',
    );
  } finally {
    setPkcClientForTest(null);
    for (const address of queued()) dequeue(address);
  }
});

test('a crawl timing out after a peer’s timeout reset leaves the replacement client alone', async () => {
  for (const address of queued()) dequeue(address);
  const timeout = config.crawlTimeoutMs;
  const concurrency = config.crawlConcurrency;
  Object.defineProperty(config, 'crawlTimeoutMs', { value: 50 });
  Object.defineProperty(config, 'crawlConcurrency', { value: 2 });

  // The replacement's call is in flight when the second hung crawl times out;
  // destroying the replacement aborts it, as pkc-js does.
  let answer!: (value: unknown) => void;
  let abort!: (err: Error) => void;
  const replacementCall = new Promise<unknown>((resolve, reject) => {
    answer = resolve;
    abort = reject;
  });
  const replacement = {
    getCommunity: () => {
      // Answer only once hung-b.bso, the second crawl to time out, has settled.
      const poll = () => {
        if (queueRow('hung-b.bso')?.status === 'running') setTimeout(poll, 1);
        else answer({ posts: { pages: { new: { comments: [] } } } });
      };
      poll();
      return replacementCall;
    },
    getComment: async () => ({}),
    destroy: async () => abort(new Error('client destroyed')),
  };
  // Both hung crawls share this client. Tearing it down makes way for the
  // replacement, the way the next getPkcClient() would connect one.
  let replaced = false;
  setPkcClientForTest(
    Promise.resolve({
      getCommunity: () => new Promise<never>(() => {}),
      getComment: async () => ({}),
      destroy: async () => {
        if (replaced) return;
        replaced = true;
        setPkcClientForTest(Promise.resolve(replacement));
      },
    }),
  );
  try {
    for (const address of ['hung-a.bso', 'hung-b.bso', 'healthy.bso']) enqueue(address);
    // healthy.bso waits for the first free worker.
    getDb().prepare('UPDATE crawl_queue SET next_run_at = next_run_at - 1 WHERE community_address LIKE ?').run('hung-%');
    await tick();
    assert.equal(queueRow('hung-a.bso')?.status, 'failed');
    assert.equal(queueRow('hung-b.bso')?.status, 'failed');
    assert.deepEqual(queueRow('healthy.bso'), { status: 'success', last_error: null });
  } finally {
    Object.defineProperty(config, 'crawlTimeoutMs', { value: timeout });
    Object.defineProperty(config, 'crawlConcurrency', { value: concurrency });
    setPkcClientForTest(null);
    for (const address of queued()) dequeue(address);
  }
});

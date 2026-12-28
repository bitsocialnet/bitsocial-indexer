import { base58btc } from 'multiformats/bases/base58';
import { CID } from 'multiformats/cid';
import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DB_PATH = ':memory:';
const {
  applyNsfwSignals,
  getCommunity,
  getThread,
  insertComments,
  listPosts,
  searchPosts,
  setBlocklist,
  setDirectorySafeForWork,
  stats,
  upsertCommunity,
} = await import('./index.js');
type CommentInput = import('./index.js').CommentInput;

const COMMUNITY = 'test.bso';
const now = Math.floor(Date.now() / 1000);
let seq = 0;

function makeComment(overrides: Partial<CommentInput> = {}): CommentInput {
  const cid = overrides.cid ?? `cid-${++seq}`;
  return {
    cid,
    community_address: COMMUNITY,
    post_cid: cid,
    parent_cid: null,
    depth: 0,
    timestamp: now,
    author_address: 'author.bso',
    author_name: 'author',
    title: `title ${cid}`,
    content: `content ${cid}`,
    ...overrides,
  };
}

upsertCommunity({ address: COMMUNITY, last_indexed_at: now });

test('pendingApproval comments are never indexed or served', () => {
  const pending = makeComment({ cid: 'pending-1', content: 'modqueue zebra', pending_approval: true });
  assert.equal(insertComments([pending]), 0);
  assert.equal(getThread('pending-1'), null);
  assert.equal(listPosts({ community: COMMUNITY }).posts.some((p) => p.cid === 'pending-1'), false);
  assert.equal(searchPosts({ q: 'zebra' }).total, 0);
});

test('a previously-pending comment that is later approved gets indexed normally', () => {
  const cid = 'approved-1';
  assert.equal(insertComments([makeComment({ cid, pending_approval: true })]), 0);
  assert.equal(insertComments([makeComment({ cid, content: 'now approved walrus' })]), 1);
  assert.equal(getThread(cid)?.post.content, 'now approved walrus');
  assert.equal(searchPosts({ q: 'walrus' }).total, 1);
});

test('an update marking an indexed comment as pending stops serving it', () => {
  const cid = 'pending-later-1';
  assert.equal(insertComments([makeComment({ cid, content: 'unique quokka' })]), 1);
  assert.ok(getThread(cid));
  assert.equal(searchPosts({ q: 'quokka' }).total, 1);

  insertComments([makeComment({ cid, pending_approval: true })]);
  assert.equal(getThread(cid), null);
  assert.equal(searchPosts({ q: 'quokka' }).total, 0);
  assert.equal(listPosts({ community: COMMUNITY }).posts.some((p) => p.cid === cid), false);
});

test('removed comments become redacted tombstones that preserve thread structure', () => {
  const op = makeComment({ cid: 'op-removed', content: 'op body' });
  const reply = makeComment({
    cid: 'reply-removed',
    post_cid: 'op-removed',
    parent_cid: 'op-removed',
    depth: 1,
    title: null,
    content: 'rulebreaking axolotl',
  });
  assert.equal(insertComments([op, reply]), 2);
  assert.equal(searchPosts({ q: 'axolotl', includeReplies: true }).total, 1);

  insertComments([{ ...reply, removed: true, mod_reason: 'spam' }]);
  const thread = getThread('op-removed');
  assert.ok(thread);
  const tomb = thread.replies.find((r) => r.cid === 'reply-removed');
  assert.ok(tomb, 'tombstone row still present in the thread');
  assert.equal(tomb.removed, 1);
  assert.equal(tomb.content, null);
  assert.equal(tomb.title, null);
  assert.equal(tomb.author_address, null);
  assert.equal(tomb.author_name, null);
  assert.equal(tomb.raw, null);
  assert.equal(tomb.mod_reason, 'spam');
  assert.equal(searchPosts({ q: 'axolotl', includeReplies: true }).total, 0);
  assert.equal(listPosts({ community: COMMUNITY, includeReplies: true }).posts.some((p) => p.cid === 'reply-removed'), false);
});

test('author-deleted comments are redacted the same way', () => {
  const cid = 'op-deleted';
  insertComments([makeComment({ cid, content: 'regret pangolin' })]);
  insertComments([makeComment({ cid, deleted: true })]);

  const thread = getThread(cid);
  assert.ok(thread, 'deleted OP is still fetchable as a tombstone');
  assert.equal(thread.post.deleted, 1);
  assert.equal(thread.post.content, null);
  assert.equal(searchPosts({ q: 'pangolin' }).total, 0);
  assert.equal(listPosts({ community: COMMUNITY }).posts.some((p) => p.cid === cid), false);
});

test('content persists and is marked archived after it disappears upstream', () => {
  const t1 = now - 100;
  const t2 = now - 10;
  const cid = 'op-archived';
  const community = 'complete-crawl.bso';
  insertComments([makeComment({ cid, community_address: community, content: 'ephemeral capybara', first_seen_at: t1, last_seen_at: t1 })]);
  upsertCommunity({ address: community, last_indexed_at: t1 });
  assert.equal(getThread(cid)?.post.archived, 0);

  // A successful bounded crawl does not prove that an unseen thread is gone.
  upsertCommunity({ address: community, last_indexed_at: t2 });
  assert.equal(getThread(cid)?.post.archived, 0);
  // An exhaustive all-time crawl no longer sees the thread (purged upstream).
  upsertCommunity({ address: community, last_complete_posts_crawl_at: t2 });
  const thread = getThread(cid);
  assert.ok(thread, 'thread is still served after upstream purge');
  assert.equal(thread.post.content, 'ephemeral capybara');
  assert.equal(thread.post.archived, 1);
  assert.equal(searchPosts({ q: 'capybara' }).total, 1);
  const listed = listPosts({ community }).posts.find((p) => p.cid === cid);
  assert.equal(listed?.archived, 1);

  // Seeing the OP again restores active status even after an earlier absence.
  insertComments([makeComment({ cid, community_address: community, last_seen_at: now })]);
  assert.equal(getThread(cid)?.post.archived, 0);
});

test('an explicit upstream archived flag also marks the thread archived', () => {
  const cid = 'op-flagged-archived';
  insertComments([makeComment({ cid, upstream_archived: true, last_seen_at: now })]);
  upsertCommunity({ address: COMMUNITY, last_indexed_at: now });
  assert.equal(getThread(cid)?.post.archived, 1);
});

test('explicit unarchive reverses the flag while omission preserves prior moderation', () => {
  const post = makeComment({ cid: 'unarchive-op', upstream_archived: true });
  insertComments([post]);
  insertComments([{ ...post, upstream_archived: undefined }]);
  assert.equal(getThread(post.cid)?.post.archived, 1);
  insertComments([{ ...post, upstream_archived: false }]);
  assert.equal(getThread(post.cid)?.post.archived, 0);
  assert.equal(getThread(post.cid)?.post.upstream_archived, 0);
});

test('replies inherit the root status regardless of their own crawl age or flag', () => {
  const community = 'reply-status.bso';
  upsertCommunity({ address: community, last_indexed_at: now, last_complete_posts_crawl_at: now - 10 });
  const post = makeComment({ cid: 'status-root', community_address: community, last_seen_at: now });
  const reply = makeComment({
    cid: 'status-reply', community_address: community, post_cid: post.cid, parent_cid: post.cid,
    depth: 1, last_seen_at: now - 100, content: 'inherited platypus', upstream_archived: true,
  });
  insertComments([post, reply]);
  assert.equal(getThread(post.cid)?.replies[0]?.archived, 0, 'stale/depth-limited replies remain live with their root');
  assert.equal(getThread(reply.cid)?.post.archived, 0, 'direct reply lookup agrees');
  assert.equal(searchPosts({ q: 'platypus', includeReplies: true, status: 'active' }).total, 1);
  assert.equal(listPosts({ community, includeReplies: true }).posts.find((p) => p.cid === reply.cid)?.archived, 0);

  insertComments([{ ...post, upstream_archived: true }]);
  assert.equal(getThread(post.cid)?.replies[0]?.archived, 1);
  insertComments([{ ...post, upstream_archived: false, last_seen_at: now - 100 }]);
  assert.equal(getThread(post.cid)?.replies[0]?.archived, 1, 'inferred root archive also applies to replies');
  assert.equal(searchPosts({ q: 'platypus', includeReplies: true, status: 'archived' }).total, 1);
});

test('an orphan reply has no inferred archive status without root evidence', () => {
  const community = 'orphan-status.bso';
  upsertCommunity({ address: community, last_complete_posts_crawl_at: now });
  const reply = makeComment({
    cid: 'orphan-reply', community_address: community, post_cid: 'unknown-root', parent_cid: 'unknown-root',
    depth: 1, last_seen_at: now - 100,
  });
  insertComments([reply]);
  assert.equal(getThread(reply.cid)?.post.archived, 0);
  insertComments([{ ...reply, upstream_archived: true }]);
  assert.equal(getThread(reply.cid)?.post.archived, 1, 'own explicit archive flag remains usable');
});

test('search status filters both rows and totals before pagination and composes with other filters', () => {
  const community = 'search-status.bso';
  upsertCommunity({ address: community, last_complete_posts_crawl_at: now - 10 });
  insertComments(Array.from({ length: 6 }, (_, i) => makeComment({
    cid: `search-status-${i}`, community_address: community, content: 'statuswombat',
    author_address: 'status-author.bso', link: 'https://example.com/status', timestamp: now - i,
    last_seen_at: i % 2 === 0 ? now : now - 100,
  })));
  const query = { q: 'statuswombat', community, author: 'status-author.bso', site: 'example.com', time: 'day' as const, sort: 'new' as const };
  assert.equal(searchPosts(query).total, 6, 'omitting status stays backward compatible');
  assert.equal(searchPosts({ ...query, status: 'all' }).total, 6);
  const active = searchPosts({ ...query, status: 'active', page: 2, limit: 2 });
  assert.equal(active.total, 3);
  assert.deepEqual(active.posts.map((p) => p.cid), ['search-status-4']);
  const archived = searchPosts({ ...query, status: 'archived', limit: 2 });
  assert.equal(archived.total, 3);
  assert.deepEqual(archived.posts.map((p) => p.cid), ['search-status-1', 'search-status-3']);
  assert.equal(searchPosts({ community, author: 'status-author.bso', status: 'archived' }).total, 3, 'advanced-only query');
  assert.equal(searchPosts({ status: 'active' }).total, 0, 'status alone is not a search');
  assert.equal(searchPosts({ ...query, status: 'active', community: 'elsewhere.bso' }).total, 0);
  insertComments([makeComment({ cid: 'search-status-0', community_address: community, author_address: 'status-author.bso', nsfw: true })]);
  assert.equal(searchPosts({ ...query, status: 'active', nsfw: false }).total, 2, 'NSFW still narrows');
});

test('re-crawls refresh counters and last_seen_at but never blank archived content', () => {
  const cid = 'op-recrawl';
  insertComments([makeComment({ cid, content: 'original text', upvote_count: 1, last_seen_at: now - 50 })]);
  // Upstream update with no content (e.g. a stripped page entry) must not erase it.
  assert.equal(
    insertComments([makeComment({ cid, title: null, content: null, upvote_count: 7, reply_count: 3, last_seen_at: now })]),
    0,
  );
  const post = getThread(cid)?.post;
  assert.equal(post?.content, 'original text');
  assert.equal(post?.upvote_count, 7);
  assert.equal(post?.reply_count, 3);
  assert.equal(post?.last_seen_at, now);
});

test('a re-crawl that edits a comment re-indexes its new text for search', () => {
  const cid = 'op-edited';
  insertComments([makeComment({ cid, title: 'kinkajou notes', content: 'original quetzal', author_name: 'Saola' })]);
  assert.equal(searchPosts({ q: 'quetzal' }).total, 1);

  // An author edit reaches the crawler as new text on the same CID.
  insertComments([makeComment({ cid, title: 'fossa notes', content: 'edited binturong', author_name: 'Dhole' })]);
  assert.equal(getThread(cid)?.post.content, 'edited binturong');
  assert.equal(searchPosts({ q: 'binturong' }).total, 1, 'the edited body is searchable');
  assert.equal(searchPosts({ selftext: 'binturong' }).total, 1);
  assert.equal(searchPosts({ q: 'fossa' }).total, 1, 'the edited title is searchable');
  assert.equal(searchPosts({ q: 'dhole' }).total, 1, 'the new display name is searchable');
  for (const old of ['quetzal', 'kinkajou', 'saola']) {
    assert.equal(searchPosts({ q: old }).total, 0, `the replaced text "${old}" no longer matches`);
  }

  // A re-crawl that omits the text keeps the stored text, and its index entry.
  insertComments([makeComment({ cid, title: null, content: null, author_name: null })]);
  assert.equal(searchPosts({ q: 'binturong' }).total, 1);
});

test('re-crawls move legacy-address rows under the configured canonical community', () => {
  const cid = 'op-legacy-community';
  const archivedCid = 'op-legacy-community-archived';
  insertComments([
    makeComment({ cid, community_address: 'test.eth' }),
    makeComment({ cid: archivedCid, community_address: 'test.eth' }),
  ]);
  assert.equal(listPosts({ community: 'test.eth' }).posts.some((p) => p.cid === cid), true);

  insertComments([makeComment({ cid, community_address: COMMUNITY })]);
  assert.equal(listPosts({ community: 'test.eth' }).posts.some((p) => p.cid === cid), false);
  assert.equal(listPosts({ community: COMMUNITY }).posts.some((p) => p.cid === cid), true);
  assert.equal(listPosts({ community: COMMUNITY }).posts.some((p) => p.cid === archivedCid), true);
});

test('blocklist (comment scope) redacts a takedown tombstone and drops it from search', () => {
  const op = makeComment({ cid: 'bl-op', content: 'infringing narwhal' });
  const reply = makeComment({
    cid: 'bl-reply',
    post_cid: 'bl-op',
    parent_cid: 'bl-op',
    depth: 1,
    title: null,
    content: 'innocent bystander reply',
  });
  assert.equal(insertComments([op, reply]), 2);
  assert.equal(searchPosts({ q: 'narwhal' }).total, 1);

  setBlocklist([{ cid: 'bl-op', scope: 'comment', reason: 'DMCA #42' }]);
  const thread = getThread('bl-op');
  assert.ok(thread, 'blocked OP is still fetchable as a tombstone');
  assert.equal(thread.post.takedown, 1);
  assert.equal(thread.post.takedown_reason, 'DMCA #42');
  assert.equal(thread.post.title, null);
  assert.equal(thread.post.content, null);
  assert.equal(thread.post.author_address, null);
  assert.equal(thread.post.author_name, null);
  assert.equal(thread.post.raw, null);
  // Comment scope leaves the rest of the thread alone.
  const rep = thread.replies.find((r) => r.cid === 'bl-reply');
  assert.equal(rep?.takedown, 0);
  assert.equal(rep?.content, 'innocent bystander reply');
  assert.equal(searchPosts({ q: 'narwhal' }).total, 0);
  assert.equal(listPosts({ community: COMMUNITY }).posts.some((p) => p.cid === 'bl-op'), false);
  setBlocklist([]);
});

test('blocklist (thread scope) redacts the post and every reply', () => {
  insertComments([
    makeComment({ cid: 'blt-op', content: 'whole thread ocelot' }),
    makeComment({
      cid: 'blt-r1',
      post_cid: 'blt-op',
      parent_cid: 'blt-op',
      depth: 1,
      title: null,
      content: 'reply ocelot one',
    }),
  ]);
  setBlocklist([{ cid: 'blt-op', scope: 'thread', reason: 'court order' }]);

  const thread = getThread('blt-op');
  assert.ok(thread);
  assert.equal(thread.post.takedown, 1);
  const r1 = thread.replies.find((r) => r.cid === 'blt-r1');
  assert.equal(r1?.takedown, 1);
  assert.equal(r1?.takedown_reason, 'court order');
  assert.equal(r1?.content, null);
  assert.equal(searchPosts({ q: 'ocelot', includeReplies: true }).total, 0);
});

test('re-crawling a blocklisted thread does not resurrect it', () => {
  // Upstream upsert of the blocked OP…
  insertComments([makeComment({ cid: 'blt-op', content: 'whole thread ocelot', upvote_count: 9 })]);
  // …and a brand-new reply crawled into the blocked thread.
  insertComments([
    makeComment({
      cid: 'blt-r2',
      post_cid: 'blt-op',
      parent_cid: 'blt-op',
      depth: 1,
      title: null,
      content: 'late reply ocelot',
    }),
  ]);

  const thread = getThread('blt-op');
  assert.ok(thread);
  assert.equal(thread.post.takedown, 1);
  assert.equal(thread.post.content, null);
  const r2 = thread.replies.find((r) => r.cid === 'blt-r2');
  assert.equal(r2?.takedown, 1, 'new reply in a blocked thread is born redacted');
  assert.equal(r2?.content, null);
  assert.equal(searchPosts({ q: 'ocelot', includeReplies: true }).total, 0);
});

test('removing a blocklist entry restores content, listings, and search', () => {
  setBlocklist([]);
  const thread = getThread('blt-op');
  assert.ok(thread);
  assert.equal(thread.post.takedown, 0);
  assert.equal(thread.post.takedown_reason, null);
  assert.equal(thread.post.content, 'whole thread ocelot');
  assert.equal(thread.post.upvote_count, 9, 're-crawl updates applied while blocked survive');
  const r2 = thread.replies.find((r) => r.cid === 'blt-r2');
  assert.equal(r2?.content, 'late reply ocelot');
  assert.equal(searchPosts({ q: 'ocelot', includeReplies: true }).total, 3, 'FTS re-indexed on unblock');
  assert.equal(listPosts({ community: COMMUNITY }).posts.some((p) => p.cid === 'blt-op'), true);
});

test('unblocking a comment that is also mod-removed keeps it a tombstone', () => {
  insertComments([makeComment({ cid: 'bl-removed', content: 'double jeopardy ibex' })]);
  insertComments([makeComment({ cid: 'bl-removed', removed: true })]);
  setBlocklist([{ cid: 'bl-removed', scope: 'comment', reason: null }]);
  setBlocklist([]);
  assert.equal(getThread('bl-removed')?.post.removed, 1);
  assert.equal(getThread('bl-removed')?.post.content, null);
  assert.equal(searchPosts({ q: 'ibex' }).total, 0, 'unblock never re-indexes removed content');
});

test('search excludes a flagged comment when asked, and includes it when not', () => {
  insertComments([makeComment({ cid: 'nsfw-comment', content: 'explicit tapir', nsfw: true })]);

  assert.equal(searchPosts({ q: 'tapir', nsfw: false }).total, 0);
  assert.equal(searchPosts({ q: 'tapir', nsfw: true }).total, 1);
  assert.equal(searchPosts({ q: 'tapir' }).total, 1, 'no opinion means no filtering');
});

test('search excludes every result from an NSFW community, flagged or not', () => {
  const community = 'nsfw-community.bso';
  upsertCommunity({ address: community, last_indexed_at: now });
  insertComments([makeComment({ cid: 'nsfw-com-op', community_address: community, content: 'tame gerenuk' })]);
  assert.equal(searchPosts({ q: 'gerenuk', nsfw: false }).total, 1);

  setDirectorySafeForWork([{ address: community, safeForWork: false }]);
  assert.equal(getCommunity(community)?.nsfw, 1);
  assert.equal(searchPosts({ q: 'gerenuk', nsfw: false }).total, 0);
  assert.equal(searchPosts({ q: 'gerenuk', nsfw: true }).total, 1);

  setDirectorySafeForWork([]);
  assert.equal(searchPosts({ q: 'gerenuk', nsfw: false }).total, 1);
});

test('the NSFW filter applies to the result total as well as the page', () => {
  const community = 'nsfw-total.bso';
  upsertCommunity({ address: community, last_indexed_at: now });
  insertComments([
    makeComment({ cid: 'nsfw-total-1', community_address: community, content: 'counted markhor' }),
    makeComment({ cid: 'nsfw-total-2', community_address: community, content: 'counted markhor', nsfw: true }),
  ]);

  const excluded = searchPosts({ q: 'markhor', nsfw: false });
  assert.equal(excluded.total, 1);
  assert.equal(excluded.posts.length, 1);

  const listed = listPosts({ community, nsfw: false });
  assert.equal(listed.total, 1);
  assert.equal(listed.posts.length, 1);
  assert.equal(listPosts({ community }).total, 2, 'listings are unfiltered by default');
});

test('an update that omits nsfw never un-flags an already-flagged comment', () => {
  const cid = 'nsfw-sticky';
  insertComments([makeComment({ cid, content: 'sticky serval', nsfw: true })]);
  insertComments([makeComment({ cid, upvote_count: 3 })]);

  assert.equal(getThread(cid)?.post.nsfw, 1);
  assert.equal(getThread(cid)?.post.upvote_count, 3, 'the rest of the update still applied');
  assert.equal(searchPosts({ q: 'serval', nsfw: false }).total, 0);
});

test('a flagged comment that stops being served no longer infers its community NSFW', () => {
  // Undeclared and in no directory, so inference is the only signal left.
  const community = 'nsfw-tombstone.bso';
  upsertCommunity({ address: community, last_indexed_at: now });
  for (const [state, change] of [
    ['mod-removed', { removed: true }],
    ['author-deleted', { deleted: true }],
    ['back in the mod queue', { pending_approval: true }],
  ] as const) {
    const cid = `nsfw-tombstone-${state}`;
    insertComments([makeComment({ cid, community_address: community, content: 'tombstoned margay', nsfw: true })]);
    applyNsfwSignals();
    assert.equal(getCommunity(community)?.nsfw, 1, 'a served flagged comment infers NSFW');

    insertComments([makeComment({ cid, community_address: community, ...change })]);
    applyNsfwSignals();
    assert.equal(getCommunity(community)?.nsfw, 0, `a ${state} flagged comment no longer counts`);
  }

  const taken = 'nsfw-tombstone-takedown';
  insertComments([makeComment({ cid: taken, community_address: community, content: 'tombstoned margay', nsfw: true })]);
  applyNsfwSignals();
  assert.equal(getCommunity(community)?.nsfw, 1);
  // No crawl in between: the blocklist re-resolves on its own, so restoring a
  // flagged comment re-raises its community before the next crawl pass.
  setBlocklist([{ cid: taken, scope: 'comment', reason: null }]);
  assert.equal(getCommunity(community)?.nsfw, 0, 'a taken-down flagged comment no longer counts');
  setBlocklist([]);
  assert.equal(getCommunity(community)?.nsfw, 1, 'restoring it brings the inference back');
});

test('stats count only servable comments', () => {
  const before = stats();
  insertComments([
    makeComment({ cid: 'stats-visible' }),
    makeComment({ cid: 'stats-removed', removed: true }),
    makeComment({ cid: 'stats-pending', pending_approval: true }),
  ]);
  const after = stats();
  assert.equal(after.posts, before.posts + 1);
});

// ── old.reddit-style advanced search filters ─────────────────────────────────

test('search: author matches the address or the display name, exactly', () => {
  insertComments([
    makeComment({ cid: 'adv-author-1', author_address: 'lena.bso', author_name: 'Lena', content: 'filtered ringtail' }),
    makeComment({
      cid: 'adv-author-2',
      author_address: 'lena-imposter.bso',
      author_name: 'Lena Imposter',
      content: 'filtered ringtail',
    }),
  ]);

  assert.equal(searchPosts({ q: 'ringtail' }).total, 2);
  assert.equal(searchPosts({ q: 'ringtail', author: 'lena.bso' }).total, 1, 'by address');
  assert.equal(searchPosts({ q: 'ringtail', author: 'Lena' }).total, 1, 'or by display name');
  assert.equal(searchPosts({ q: 'ringtail', author: 'LENA.BSO' }).total, 1, 'case-insensitively');
  assert.equal(searchPosts({ q: 'ringtail', author: 'lena' }).total, 1, 'the name is not the address');
  assert.equal(searchPosts({ q: 'ringtail', author: 'len' }).total, 0, 'exact — never a prefix');
  assert.equal(searchPosts({ q: 'ringtail', author: 'imposter' }).total, 0, 'and never a substring');
});

test('search: site matches the parsed link host, subdomains included', () => {
  insertComments([
    makeComment({ cid: 'adv-site-1', link: 'https://example.com/ink-study', content: 'linked quoll' }),
    makeComment({ cid: 'adv-site-2', link: 'https://sub.example.com/other', content: 'linked quoll' }),
    makeComment({ cid: 'adv-site-3', link: 'https://evil.test/?r=example.com', content: 'linked quoll' }),
    makeComment({ cid: 'adv-site-4', link: 'https://notexample.com/x', content: 'linked quoll' }),
  ]);
  const cids = (site: string) =>
    searchPosts({ q: 'quoll', site })
      .posts.map((p) => p.cid)
      .sort();

  assert.deepEqual(cids('example.com'), ['adv-site-1', 'adv-site-2'], 'the host and its subdomains');
  assert.deepEqual(cids('EXAMPLE.com'), ['adv-site-1', 'adv-site-2'], 'case-insensitively');
  assert.deepEqual(cids('https://example.com/whatever'), ['adv-site-1', 'adv-site-2'], 'a pasted URL works too');
  assert.deepEqual(cids('sub.example.com'), ['adv-site-2'], 'and narrows to the subdomain when asked');
  assert.deepEqual(cids('xample.com'), [], 'no suffix match without the dot boundary');
  assert.equal(searchPosts({ q: 'quoll', site: 'example.com' }).total, 2, 'a URL that merely mentions the domain is not a match');
});

test('search: url is a substring of the whole link, which site is not', () => {
  assert.equal(searchPosts({ q: 'quoll', url: 'ink-study' }).total, 1, 'reaches into the path');
  assert.equal(searchPosts({ q: 'quoll', url: 'example.com' }).total, 4, 'and does not care where it appears');
  assert.equal(searchPosts({ q: 'quoll', url: '%' }).total, 0, 'LIKE wildcards are escaped, not honoured');
  assert.equal(searchPosts({ q: 'quoll', url: 'INK-STUDY' }).total, 1, 'case-insensitively');
});

test('search: selftext matches the body alone, not the title', () => {
  insertComments([
    makeComment({ cid: 'adv-text-1', title: 'tokenizer', content: 'a note about numbat' }),
    makeComment({ cid: 'adv-text-2', title: 'nothing to see', content: 'a tokenizer for numbat' }),
  ]);

  assert.equal(searchPosts({ q: 'numbat' }).total, 2);
  const body = searchPosts({ q: 'numbat', selftext: 'tokenizer' });
  assert.equal(body.total, 1);
  assert.equal(body.posts[0]?.cid, 'adv-text-2');
  assert.equal(searchPosts({ selftext: 'tokenizer' }).total, 1, 'and works as the whole query');
});

test('search: self is three-state — yes, no, and no opinion', () => {
  insertComments([
    makeComment({ cid: 'adv-self-text', content: 'threestate kudu' }),
    makeComment({ cid: 'adv-self-link', content: 'threestate kudu', link: 'https://example.org/a' }),
    makeComment({ cid: 'adv-self-blank', content: 'threestate kudu', link: '' }),
  ]);
  const cids = (self?: 'yes' | 'no') =>
    searchPosts({ q: 'kudu', self })
      .posts.map((p) => p.cid)
      .sort();

  assert.deepEqual(cids(), ['adv-self-blank', 'adv-self-link', 'adv-self-text'], 'absent means no opinion');
  assert.deepEqual(cids('yes'), ['adv-self-blank', 'adv-self-text'], 'text posts only');
  assert.deepEqual(cids('no'), ['adv-self-link'], 'link posts only');
});

test('search: the advanced filters compose instead of the last one winning', () => {
  insertComments([
    makeComment({ cid: 'adv-mix-1', author_address: 'mixa.bso', link: 'https://example.com/ink-study', content: 'compose serow' }),
    makeComment({ cid: 'adv-mix-2', author_address: 'mixb.bso', link: 'https://example.com/ink-study', content: 'compose serow' }),
    makeComment({ cid: 'adv-mix-3', author_address: 'mixa.bso', link: 'https://other.test/ink-study', content: 'compose serow' }),
    makeComment({ cid: 'adv-mix-4', author_address: 'mixa.bso', link: 'https://example.com/gallery', content: 'compose serow' }),
  ]);

  assert.equal(searchPosts({ q: 'serow', author: 'mixa.bso' }).total, 3);
  assert.equal(searchPosts({ q: 'serow', author: 'mixa.bso', site: 'example.com' }).total, 2);
  assert.equal(searchPosts({ q: 'serow', author: 'mixa.bso', site: 'example.com', url: 'ink-study' }).total, 1);
  assert.equal(
    searchPosts({ q: 'serow', author: 'mixa.bso', site: 'example.com', url: 'ink-study', self: 'no' }).total,
    1,
    'a filter that agrees with the rest changes nothing',
  );
  assert.equal(
    searchPosts({ q: 'serow', author: 'mixa.bso', site: 'example.com', url: 'ink-study', self: 'yes' }).total,
    0,
    'and one that contradicts them empties the result',
  );
  assert.equal(searchPosts({ q: 'gerbil', author: 'mixa.bso' }).total, 0, 'free text narrows too');

  const narrowed = searchPosts({ q: 'serow', author: 'mixa.bso', site: 'example.com' });
  assert.equal(narrowed.posts.length, narrowed.total, 'the total counts the filtered rows, not the matched ones');
});

test('search: the advanced filters compose with community and the NSFW default', () => {
  const community = 'adv-nsfw.bso';
  upsertCommunity({ address: community, last_indexed_at: now });
  insertComments([
    makeComment({ cid: 'adv-nsfw-1', community_address: community, author_address: 'saiga.bso', content: 'filtered saiga' }),
    makeComment({ cid: 'adv-nsfw-2', author_address: 'saiga.bso', content: 'filtered saiga', nsfw: true }),
  ]);

  assert.equal(searchPosts({ q: 'saiga', author: 'saiga.bso' }).total, 2, 'no opinion on NSFW');
  assert.equal(searchPosts({ q: 'saiga', author: 'saiga.bso', nsfw: false }).total, 1);
  assert.equal(searchPosts({ q: 'saiga', author: 'saiga.bso', community }).total, 1);
  assert.equal(searchPosts({ q: 'saiga', author: 'saiga.bso', community, nsfw: false }).total, 1);
});

test('search: filters alone are a query, but no filters and no q are not', () => {
  assert.equal(searchPosts({ q: '' }).total, 0);
  assert.equal(searchPosts({}).total, 0);
  assert.equal(searchPosts({ q: '', community: COMMUNITY }).total, 0, 'a community is not a search by itself');
  assert.equal(searchPosts({ q: '', author: 'mixa.bso' }).total, 3, 'an author is');
  assert.equal(searchPosts({ site: 'other.test' }).total, 1);
  assert.equal(searchPosts({ url: 'ink-study', self: 'no' }).total, 4);
  assert.equal(searchPosts({ author: 'mixa.bso', self: 'yes' }).total, 0);
});

// ── search by CID ────────────────────────────────────────────────────────────

test('search: a CID names the stored comment, not the rows that reference it', () => {
  const ghost = 'QmbEqHPax4wzdfU38Fy1udLpVk8RhbMpAz5jnJW986iD7x'; // never indexed
  const reply = 'Qmd3qMs7SQ73khYL9pEvmSK2YQrWEWNwPtuNBr6EgyK28h';
  insertComments([makeComment({ cid: reply, post_cid: ghost, parent_cid: ghost, depth: 1, title: null, content: 'orphaned wombat' })]);

  assert.equal(searchPosts({ q: reply, includeReplies: true }).total, 1);
  assert.equal(searchPosts({ q: ghost, includeReplies: true }).total, 0, 'a post_cid/parent_cid-only CID was never archived');
  assert.equal(getThread(ghost), null, 'consistent with the thread endpoint');
});

test('search: a CID lookup composes with the filters, and serves tombstones only bare', () => {
  const cid = 'QmfTQPdzDNWFdR2NTpgQTQxKxVKuPuHaEoDErrz7vnnvtd';
  const original = makeComment({
    cid,
    author_address: 'wren.bso',
    content: 'filtered wren',
    link: 'https://example.com/nest',
    timestamp: now - 2 * 86_400,
  });
  insertComments([original]);

  assert.equal(searchPosts({ q: cid }).total, 1);
  assert.equal(searchPosts({ q: cid, author: 'wren.bso' }).total, 1);
  assert.equal(searchPosts({ q: cid, author: 'lark.bso' }).total, 0, 'author narrows');
  assert.equal(searchPosts({ q: cid, selftext: 'wren' }).total, 1);
  assert.equal(searchPosts({ q: cid, selftext: 'lark' }).total, 0, 'selftext narrows');
  assert.equal(searchPosts({ q: cid, site: 'example.com', self: 'no' }).total, 1);
  assert.equal(searchPosts({ q: cid, self: 'yes' }).total, 0, 'self narrows');
  assert.equal(searchPosts({ q: cid, community: COMMUNITY }).total, 1);
  assert.equal(searchPosts({ q: cid, community: 'elsewhere.bso' }).total, 0, 'community narrows');
  assert.equal(searchPosts({ q: cid, time: 'week' }).total, 1);
  assert.equal(searchPosts({ q: cid, time: 'day' }).total, 0, 'time narrows');

  insertComments([{ ...original, removed: true }]);
  const bare = searchPosts({ q: cid });
  assert.equal(bare.total, 1, 'the bare lookup serves the tombstone');
  assert.equal(bare.posts[0]?.removed, 1);
  assert.equal(bare.posts[0]?.content, null);
  assert.equal(bare.posts[0]?.author_address, null);
  assert.equal(searchPosts({ q: cid, author: 'wren.bso' }).total, 0, 'but no filter may answer over redacted columns');
  assert.equal(searchPosts({ q: cid, site: 'example.com' }).total, 0);
  assert.equal(searchPosts({ q: cid, selftext: 'wren' }).total, 0);
  assert.equal(searchPosts({ q: cid, community: COMMUNITY }).total, 1, 'what the tombstone shows anyway still narrows');
});

test('search: the CID key is the CID, not the string it was typed as', () => {
  const cid = 'bafkreib22pq7c2lyqszbdatdv2ukus5ryaswzibozm5uyf2bhiwr3rg3fy';
  insertComments([makeComment({ cid, content: 'canonical hoopoe' })]);
  const base58 = CID.parse(cid).toString(base58btc); // the same CID in another multibase
  assert.notEqual(base58, cid);
  assert.equal(searchPosts({ q: base58 }).posts[0]?.cid, cid);
  assert.equal(searchPosts({ q: ` ${cid} ` }).total, 1, 'surrounding whitespace is trimmed');
});

test('search: a CID hit keeps total, page and limit consistent', () => {
  const cid = 'QmSZ71aZ4K82Xhy4zVNeDxzcmPVDgzWVDPgLJVgZpp9Csu';
  insertComments([makeComment({ cid, content: 'paged dunnart' })]);
  const first = searchPosts({ q: cid, limit: 5 });
  assert.deepEqual([first.total, first.page, first.limit, first.posts.length], [1, 1, 5, 1]);
  const second = searchPosts({ q: cid, limit: 5, page: 2 });
  assert.deepEqual([second.total, second.page, second.limit, second.posts.length], [1, 2, 5, 0], 'page 2 of one hit is empty but still counts it');
});

test('served raw keeps only cids and numbers of the reply pages its CommentUpdate embeds', () => {
  const embedded = {
    comment: { content: 'own body', signature: { signature: 'op-sig' } },
    commentUpdate: {
      cid: 'raw-op',
      number: 3,
      upvoteCount: 5,
      replies: {
        pageCids: { new: 'QmPage' },
        pages: {
          best: {
            nextCid: 'QmNext',
            comments: [
              {
                comment: { content: 'embedded secret reply', link: 'https://example.com/secret.png', author: { address: 'secret-author' } },
                commentUpdate: {
                  cid: 'raw-reply',
                  number: 7,
                  edit: { content: 'edited secret' },
                  replies: { pages: { best: { comments: [{ comment: { content: 'nested secret' }, commentUpdate: { cid: 'raw-nested', number: 8 } }] } } },
                },
              },
              'not a comment',
            ],
          },
        },
      },
    },
  };
  insertComments([makeComment({ cid: 'raw-op', content: 'raw op body', raw: JSON.stringify(embedded) })]);

  const served = [
    getThread('raw-op')?.post.raw,
    listPosts({ community: COMMUNITY, limit: 100 }).posts.find((p) => p.cid === 'raw-op')?.raw,
    searchPosts({ q: 'raw op body' }).posts.find((p) => p.cid === 'raw-op')?.raw,
  ];
  for (const raw of served) {
    assert.ok(raw);
    assert.doesNotMatch(raw, /secret/);
    assert.deepEqual(JSON.parse(raw), {
      comment: embedded.comment,
      commentUpdate: {
        cid: 'raw-op',
        number: 3,
        upvoteCount: 5,
        replies: {
          pages: {
            best: {
              comments: [
                {
                  commentUpdate: {
                    cid: 'raw-reply',
                    number: 7,
                    replies: { pages: { best: { comments: [{ commentUpdate: { cid: 'raw-nested', number: 8 } }] } } },
                  },
                },
                { commentUpdate: {} },
              ],
            },
          },
        },
      },
    });
  }
});

test('served raw is unchanged without reply pages and withheld when it does not parse', () => {
  // A `replies` key outside the CommentUpdate is not a reply page: parsed, then served as stored.
  const plain = JSON.stringify({ comment: { content: 'plain body', replies: 'not pages' }, commentUpdate: { number: 4 } });
  insertComments([
    makeComment({ cid: 'raw-plain', raw: plain }),
    makeComment({ cid: 'raw-broken', raw: '{"commentUpdate":{"replies": ' }),
  ]);
  assert.equal(getThread('raw-plain')?.post.raw, plain);
  assert.equal(getThread('raw-broken')?.post.raw, null);
});

test('archive reads preserve historical records without revalidating them as network input', () => {
  // Archives already contain pre-rename comments and author edits that old
  // nodes signed without communityPublicKey. pkc-js 0.0.189 rightly refuses
  // those as *network* input, but an indexer must continue to serve its stored
  // historical record; this API path never feeds archive JSON back to pkc-js.
  const historical = JSON.stringify({
    comment: {
      content: 'historical archive record',
      subplebbitAddress: 'legacy-board.eth',
      signature: { signedPropertyNames: ['content', 'subplebbitAddress'] },
    },
    commentUpdate: {
      cid: 'legacy-raw',
      edit: {
        content: 'historical edit',
        signature: { signedPropertyNames: ['content'] },
      },
    },
  });
  insertComments([makeComment({ cid: 'legacy-raw', content: 'historical archive record', raw: historical })]);

  assert.equal(getThread('legacy-raw')?.post.raw, historical);
  assert.equal(
    listPosts({ community: COMMUNITY, limit: 100 }).posts.find((post) => post.cid === 'legacy-raw')?.raw,
    historical,
  );
  assert.equal(searchPosts({ q: 'historical archive record' }).posts.find((post) => post.cid === 'legacy-raw')?.raw, historical);
});

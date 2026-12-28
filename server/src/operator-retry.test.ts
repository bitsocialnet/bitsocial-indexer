import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.DB_PATH = ':memory:';
process.env.DIRECTORY_DEFAULTS_SOURCE = '';
const { pollBlocklist } = await import('./blocklist.js');
const { pollNsfwOverrides } = await import('./nsfw.js');
const { getDb, getThread, insertComments, getCommunity, upsertCommunity } = await import('./db/index.js');
const dir = mkdtempSync(join(tmpdir(), 'indexer-operator-retry-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

for (const { name, poll, records, current } of [
  { name: 'blocklist', poll: pollBlocklist, records: ['retry-op'], current: () => getThread('retry-op')?.post.takedown },
  {
    name: 'overrides',
    poll: pollNsfwOverrides,
    records: [{ address: 'retry.bso', nsfw: true }],
    current: () => getCommunity('retry.bso')?.nsfw,
  },
]) {
  test(`${name} retries a rolled-back update and deletion without another file change`, async () => {
    upsertCommunity({ address: 'retry.bso', safe_for_work: 1 });
    insertComments([{ cid: 'retry-op', community_address: 'retry.bso', post_cid: 'retry-op', depth: 0, timestamp: 1 }]);
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify(records));
    for (const target of [1, 0]) {
      if (!target) rmSync(file);
      getDb().pragma('query_only = ON');
      try {
        assert.equal(await poll(file), false);
      } finally {
        getDb().pragma('query_only = OFF');
      }
      assert.equal(current(), 1 - target);
      assert.equal(await poll(file), true);
      assert.equal(current(), target);
    }
  });
}

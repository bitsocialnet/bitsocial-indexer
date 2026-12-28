import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// An instance that serves its archive with crawling paused (no COMMUNITIES, no
// COMMUNITIES_SOURCE) but a directory still configured. No stored NSFW flag is
// lowered until the directory has been read, so the idle crawler must read it.
const dir = mkdtempSync(join(tmpdir(), 'indexer-nsfw-idle-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(
  join(dir, '5chan-directories-defaults.json'),
  JSON.stringify({
    directories: {
      b: { directoryCode: 'b', features: { safeForWork: false } },
      a: { directoryCode: 'a', features: { safeForWork: true } },
    },
  }),
);
writeFileSync(join(dir, '5chan-b-directory.json'), JSON.stringify(['dir-nsfw.bso']));
writeFileSync(join(dir, '5chan-a-directory.json'), JSON.stringify(['dir-sfw.bso']));
process.env.DB_PATH = ':memory:';
process.env.DIRECTORY_DEFAULTS_SOURCE = join(dir, '5chan-directories-defaults.json');
process.env.COMMUNITIES = '';
process.env.COMMUNITIES_SOURCE = '';

const { startCrawler, stopCrawler, reloadDirectory } = await import('./crawler/crawler.js');
const { getCommunity, getDb, setNsfwOverrides, upsertCommunity } = await import('./db/index.js');

/** A community the previous run resolved NSFW, and stored as such. */
function storedNsfw(address: string): void {
  upsertCommunity({ address });
  getDb().prepare('UPDATE communities SET nsfw = 1 WHERE address = ?').run(address);
}

const nsfw = (address: string) => getCommunity(address)?.nsfw;

test('an idle crawler still reads the directory, so stored NSFW flags can be lowered', async () => {
  storedNsfw('dir-nsfw.bso');
  storedNsfw('dir-sfw.bso');
  storedNsfw('overridden.bso');
  // What startNsfwOverrides does before the server starts listening.
  setNsfwOverrides([{ address: 'overridden.bso', nsfw: true, reason: null }]);
  try {
    await startCrawler();
    assert.equal(nsfw('dir-nsfw.bso'), 1, 'the NSFW directory verdict applies');
    assert.equal(nsfw('dir-sfw.bso'), 0, 'a complete read settles the safe-for-work one');

    // The operator lifts the override.
    setNsfwOverrides([]);
    assert.equal(nsfw('overridden.bso'), 0, 'removing the override lowers the flag');
  } finally {
    stopCrawler();
  }
});

test('a defaults filename with no derivable lists preserves the last directory verdict', async () => {
  const other = join(dir, 'renamed.json');
  writeFileSync(other, JSON.stringify({ directories: { b: { features: { safeForWork: false } } } }));
  storedNsfw('dir-nsfw.bso');
  assert.equal(await reloadDirectory(), true);
  assert.equal(await reloadDirectory(other), false);
  assert.equal(nsfw('dir-nsfw.bso'), 1);
  writeFileSync(other, JSON.stringify({ directories: {} }));
  assert.equal(await reloadDirectory(other), true);
  assert.equal(nsfw('dir-nsfw.bso'), 0);
});

test('a failed directory write leaves the previous in-memory verdict active until retry', async () => {
  const other = join(dir, 'empty.json');
  writeFileSync(other, JSON.stringify({ directories: {} }));
  upsertCommunity({ address: 'dir-nsfw.bso' });
  assert.equal(await reloadDirectory(), true);
  getDb().pragma('query_only = ON');
  try {
    assert.equal(await reloadDirectory(other), false);
  } finally {
    getDb().pragma('query_only = OFF');
  }
  setNsfwOverrides([]);
  assert.equal(nsfw('dir-nsfw.bso'), 1);
  assert.equal(await reloadDirectory(other), true);
  assert.equal(nsfw('dir-nsfw.bso'), 0);
});

test('stopping while the first directory read is pending leaves no retry interval', async (t) => {
  rmSync(join(dir, '5chan-directories-defaults.json'), { force: true });
  const intervals = t.mock.method(globalThis, 'setInterval');
  try {
    const starting = startCrawler();
    stopCrawler();
    await starting;
    assert.equal(intervals.mock.callCount(), 0);
  } finally {
    stopCrawler();
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('a failed restart leaves operator NSFW verdicts intact for offline snapshots', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'indexer-startup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.DB_PATH = join(dir, 'indexer.db');
  const { getCommunity, getDb, setNsfwOverrides, upsertCommunity } = await import('./db/index.js');
  t.after(() => getDb().close());
  const address = 'overridden.bso';
  upsertCommunity({ address, safe_for_work: 1 });
  setNsfwOverrides([{ address, nsfw: true, reason: null }]);
  assert.equal(getCommunity(address)?.nsfw, 1);

  const source = join(dir, 'overrides.json');
  writeFileSync(source, '{');
  const restart = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))], {
    env: { ...process.env, NSFW_OVERRIDES_SOURCE: source, BLOCKLIST_SOURCE: '', PORT: '0' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(restart.status, 1, restart.stderr);
  assert.match(restart.stderr, /not starting without it/);
  assert.equal(getCommunity(address)?.nsfw, 1);
});

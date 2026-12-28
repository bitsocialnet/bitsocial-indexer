/**
 * Operator NSFW overrides (NSFW_OVERRIDES_SOURCE): a JSON file that decides,
 * for named communities, whether this instance treats them as NSFW.
 *
 * It is the highest-precedence of the four signals (see resolveNsfw in db/)
 * because the other three can be wrong: a community owner can leave
 * `features.safeForWork` unset or lie about it, a directory list may not cover
 * the address, and inference from a single flagged comment can mislabel an
 * otherwise safe-for-work community. So an override states NSFW *and* not-NSFW.
 *
 * File format — an array where each entry is a bare address or an object:
 *
 *   ["adult.bso", { "address": "art.bso", "nsfw": false, "reason": "one bad post" }]
 *
 * `nsfw` defaults to true (marking a community NSFW is the common case). The
 * file is applied at startup and re-applied whenever its mtime changes (polled
 * every 30s) — no restart needed. Removing an entry (or the whole file) hands
 * the community back to the safeForWork, directory-list and inference signals.
 */
import { readFile, stat } from 'node:fs/promises';
import { config } from './config.js';
import { setNsfwOverrides, type NsfwOverride } from './db/index.js';

const POLL_MS = 30_000;

/** Normalize parsed JSON into override entries; invalid items are skipped. */
export function parseNsfwOverrides(data: unknown): NsfwOverride[] {
  if (!Array.isArray(data)) throw new Error('nsfw overrides must be a JSON array');
  const entries: NsfwOverride[] = [];
  for (const item of data) {
    if (typeof item === 'string' && item.trim()) {
      entries.push({ address: item.trim(), nsfw: true, reason: null });
    } else if (item && typeof item === 'object' && typeof (item as { address?: unknown }).address === 'string') {
      const o = item as { address: string; nsfw?: unknown; reason?: unknown };
      if (!o.address.trim()) {
        console.error('[nsfw] skipping invalid entry:', JSON.stringify(item));
        continue;
      }
      entries.push({
        address: o.address.trim(),
        // Only an explicit `false` clears the flag; anything else marks NSFW.
        nsfw: o.nsfw !== false,
        reason: typeof o.reason === 'string' ? o.reason : null,
      });
    } else {
      console.error('[nsfw] skipping invalid entry:', JSON.stringify(item));
    }
  }
  return entries;
}

export async function loadNsfwOverrides(path: string): Promise<NsfwOverride[]> {
  return parseNsfwOverrides(JSON.parse(await readFile(path, 'utf8')));
}

let lastMtimeMs: number | null = null; // null = never checked, -1 = file absent
let timer: NodeJS.Timeout | undefined;

/**
 * Check the file's mtime and (re)apply it when it changed. Resolves false when
 * the file could not be loaded for any reason other than being absent.
 * Exported for tests.
 */
export async function pollNsfwOverrides(source = config.nsfwOverridesSource): Promise<boolean> {
  if (!source) return true;
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(source)).mtimeMs;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      // The file may still be there (a permission or I/O error on its path):
      // keep the previous overrides, as for a file that will not parse.
      console.error(`[nsfw] cannot check ${source}:`, err);
      return false;
    }
    // Missing file = no overrides (deleting the file drops back to the lists).
    mtimeMs = -1;
  }
  if (mtimeMs === lastMtimeMs) return true;
  try {
    if (mtimeMs === -1) {
      setNsfwOverrides([]);
      if (lastMtimeMs !== null) console.log(`[nsfw] ${source} is gone — overrides cleared`);
      lastMtimeMs = -1;
      return true;
    }
    const entries = await loadNsfwOverrides(source);
    setNsfwOverrides(entries);
    lastMtimeMs = mtimeMs;
    console.log(`[nsfw] applied ${entries.length} overrides from ${source}`);
    return true;
  } catch (err) {
    // A broken file keeps the previous overrides; retried on the next poll.
    console.error(`[nsfw] failed to load ${source}:`, err);
    return false;
  }
}

/** Apply the overrides now and keep watching the file for changes. */
export async function startNsfwOverrides(): Promise<void> {
  if (!config.nsfwOverridesSource) {
    setNsfwOverrides([]); // clear overrides left over from a previous configuration
    return;
  }
  // Fail closed. At startup there is no previous set to keep, and the next
  // re-resolution (any crawl) would drop every operator verdict, putting
  // communities the operator marked NSFW back into the default search.
  if (!(await pollNsfwOverrides())) {
    throw new Error(
      `NSFW_OVERRIDES_SOURCE ${config.nsfwOverridesSource} exists but could not be loaded; not starting without it`,
    );
  }
  timer = setInterval(() => void pollNsfwOverrides(), POLL_MS);
  timer.unref();
}

export function stopNsfwOverrides(): void {
  if (timer) clearInterval(timer);
}

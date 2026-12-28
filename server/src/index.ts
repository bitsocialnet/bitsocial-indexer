import { buildServer } from './api/server.js';
import { startBlocklist, stopBlocklist } from './blocklist.js';
import { config } from './config.js';
import { startCrawler, stopCrawler } from './crawler/crawler.js';
import { getDb } from './db/index.js';
import { startNsfwOverrides, stopNsfwOverrides } from './nsfw.js';

async function main(): Promise<void> {
  getDb(); // initialise schema
  // Applying takedowns recomputes NSFW flags. Load the operator verdicts
  // first so a malformed override file cannot silently clear persisted flags.
  await startNsfwOverrides();
  await startBlocklist();

  if (config.seedDemo) {
    const { seedDemo } = await import('./db/seed.js');
    console.log(`[seed] loaded ${seedDemo()} demo comments`);
  }

  const app = await buildServer();
  await app.listen({ port: config.port, host: config.host });

  // Idle unless the operator configured communities to index.
  void startCrawler();

  const shutdown = async () => {
    stopCrawler();
    stopBlocklist();
    stopNsfwOverrides();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

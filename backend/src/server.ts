import { loadConfig } from './config.js';
import { buildContainer } from './container.js';
import { buildApp } from './app.js';

const cfg = loadConfig();
const container = buildContainer(cfg);
const app = await buildApp(container);

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  try { await container.realtime.stop(); await app.close(); await container.db.close(); } finally { process.exit(0); }
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await container.db.ping();                                   // fail fast if the database is unreachable
await container.realtime.start();                            // LISTEN for message/match events (reconnects by itself if it drops)
await app.listen({ port: cfg.PORT, host: '0.0.0.0' });

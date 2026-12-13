import { startApp } from './runtime.ts';

// Entry point on Railway:  node --disable-warning=ExperimentalWarning railway/server.ts   (npm start)

const app = await startApp().catch((error: unknown) => {
  console.error(`[railway] cannot start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`[railway] ${signal}: letting the running jobs finish, then exiting`);
  // Railway gives a stopping service 0 seconds by default. Set RAILWAY_DEPLOYMENT_DRAINING_SECONDS (30 is a good value)
  // so that a run that is in the middle of a trade is not cut off.
  const clean = await app.stop(25_000);
  console.log(clean ? '[railway] stopped' : '[railway] stopped, but some jobs were still running');
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

// A forgotten promise must not kill a bot that is watching open positions: log it and carry on.
process.on('unhandledRejection', (reason) => {
  console.error(`[railway] unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});

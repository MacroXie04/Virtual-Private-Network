import { pathToFileURL } from 'node:url';
import { createControllerApplication } from './app/application.js';

async function main() {
  const app = await createControllerApplication();
  let closing = false;
  const stop = () => {
    if (closing) {
      // Repeated signals must not fall through to Node's default handler and
      // kill the process in the middle of draining a transaction.
      process.stderr.write('VPN gateway controller is already shutting down.\n');
      return;
    }
    closing = true;
    void app.close(0).finally(() => { process.exitCode = app.exitCode; });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await app.start();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write('VPN gateway controller failed to start.\n');
    process.exitCode = 1;
  });
}

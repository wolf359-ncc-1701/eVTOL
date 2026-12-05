import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runWorkerCli } from './src/runtime/worker.mjs';

export { safeBase, work } from './src/runtime/worker.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runWorkerCli();
}

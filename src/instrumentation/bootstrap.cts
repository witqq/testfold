// Node runs all --require modules before any --import. Decide in each worker
// because children can independently disable synchronous ESM loading.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const events = process.env.TESTFOLD_READ_EVENTS;
if (events) {
  if (process.features.require_module) createRequire(__filename)('./preload.js');
  else writeFileSync(join(events, 'unsupported.failed'), '', { mode: 0o600 });
}

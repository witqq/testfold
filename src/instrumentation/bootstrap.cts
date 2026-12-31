// Node runs all --require modules before any --import. Decide in each worker
// because children can independently disable synchronous ESM loading.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const events = process.env.TESTFOLD_READ_EVENTS;
if (events) {
  if (process.features.require_module) module.require('./preload.js');
  else writeFileSync(join(events, 'unsupported.failed'), '', { mode: 0o600 });
}

import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchReads } from './reads.js';

const directory = process.env.TESTFOLD_READ_EVENTS;
const root = process.env.TESTFOLD_READ_ROOT;
const ignored = process.env.TESTFOLD_READ_IGNORE;
const here = fileURLToPath(new URL('.', import.meta.url));

// Keep only the nearest application frame. Shared helpers belong to all their
// possible importers, never just the first test that evaluated a cached module.
function caller(cwd: string) {
  const limit = Error.stackTraceLimit;
  let stack: string[];
  try {
    Error.stackTraceLimit = 32;
    stack = new Error().stack?.split('\n').slice(1) ?? [];
  } finally {
    Error.stackTraceLimit = limit;
  }
  for (const frame of stack) {
    const match = frame.match(
      /(?:\(|at (?:async )?)((?:file:\/\/|[A-Za-z]:[\\/]|\/).+?):\d+:\d+\)?$/,
    );
    if (!match) continue;
    const raw = match[1]!;
    const path = raw.startsWith('file:') ? fileURLToPath(raw) : raw;
    // Module indexing, transformation and source-map verification are already
    // represented by the graph or coverage. Stop at application code first.
    const normalized = path.replaceAll('\\', '/');
    if (
      normalized.includes('/node_modules/jest-haste-map/') ||
      (normalized.includes('/node_modules/vitest/dist/') &&
        frame.includes('ModuleTransformService.readFileConcurrently ')) ||
      (normalized.includes('/node_modules/vite/dist/') && frame.includes('loadAndTransform ')) ||
      /\/node_modules\/testfold\/(dist|src)\/instrumentation\/playwright\.[jt]s$/.test(
        normalized,
      ) ||
      path === join(here, 'playwright.js')
    )
      return undefined;
    if (path.startsWith(here) || /[/\\]src[/\\]instrumentation[/\\](preload|reads)\.ts$/.test(path))
      continue;
    const file = relative(cwd, path).replaceAll('\\', '/');
    if (!file.startsWith('../') && !file.split('/').includes('node_modules')) return file;
  }
  return '';
}

if (directory && root && ignored) {
  const id = randomUUID();
  const reads = new Set<string>();
  // A program started by a test can also be imported by a different test.
  // Its static importers do not identify the spawning test.
  const entry = process.argv[1]?.replaceAll('\\', '/');
  const shared = !entry || !entry.includes('/node_modules/');
  const ledger = join(directory, 'workers');
  const output = join(directory, id + '.jsonl');
  const failed = join(directory, id + '.failed');
  // Commit each unique dependency before the operation. Workers can be terminated
  // by the engine without running exit handlers.
  try {
    writeFileSync(output, '', { flag: 'wx', mode: 0o600 });
    appendFileSync(ledger, id + '\n', { mode: 0o600 });
    watchReads(
      resolve(root),
      (kind, file) => {
        const owner = shared ? '' : caller(root);
        if (owner === undefined) return;
        const line = JSON.stringify([kind, file, owner]);
        if (reads.has(line)) return;
        try {
          appendFileSync(output, line + '\n', { flag: 'a' });
          appendFileSync(ledger, id + ' ' + createHash('sha256').update(line).digest('hex') + '\n');
          reads.add(line);
        } catch {
          try {
            writeFileSync(failed, '');
          } catch {
            process.exitCode = 2;
          }
        }
      },
      ignored,
    );
  } catch {
    try {
      writeFileSync(failed, '');
    } catch {
      process.exitCode = 2;
    }
  }
}

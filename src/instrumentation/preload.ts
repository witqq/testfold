import { inputsKey, workerInputs } from './case-inputs.js';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observeWorkerChildren } from './children.js';
import { observeJest } from './jest.js';
import { watchReads } from './reads.js';

const directory = process.env.TESTFOLD_READ_EVENTS;
const tag = /^testfold-v1:(\d+):([0-9a-f-]{36})$/.exec(process.env.TESTFOLD_PARENT_LAUNCH ?? '');
if (tag) delete process.env.TESTFOLD_PARENT_LAUNCH;
const root = process.env.TESTFOLD_READ_ROOT;
const ignored = process.env.TESTFOLD_READ_IGNORE;
const here = fileURLToPath(new URL('.', import.meta.url));

// Collect project frames only. The parent verifies the caller against this
// invocation's test report before assigning a read to any file.
function caller(cwd: string, event: { kind: string }) {
  const limit = Error.stackTraceLimit;
  let stack: string[];
  try {
    Error.stackTraceLimit = 32;
    stack = new Error().stack?.split('\n').slice(1) ?? [];
  } finally {
    Error.stackTraceLimit = limit;
  }
  const frames = new Set<string>();
  // Node spawns each test file from its internal runner. Match only the
  // immediate caller of spawn, never a runner frame below a user's test.
  if (
    event.kind === 'child' &&
    stack.some(
      (frame, index) =>
        frame.includes('node:internal/test_runner/runner:') &&
        stack[index - 1]?.includes('at spawn (node:child_process:'),
    )
  )
    return undefined;
  let resolvingSource = false;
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
    if (event.kind === 'child') {
      // Infrastructure workers do not run application commands on behalf
      // of a test. A project frame closer to the call takes precedence.
      if (
        !frames.size &&
        (normalized.includes('/node_modules/jest-worker/') ||
          (normalized.includes('/node_modules/jest-haste-map/') &&
            frame.includes('runGetSockname ')) ||
          (normalized.includes('/node_modules/playwright/lib/runner/') &&
            frame.includes('WorkerHost.startRunner ')) ||
          normalized.includes('/node_modules/tinypool/') ||
          normalized.includes('/node_modules/vitest/dist/') ||
          (normalized.includes('/node_modules/esbuild/') &&
            frame.includes('ensureServiceIsRunning')))
      )
        return undefined;
    } else if (
      !frames.size &&
      event.kind === 'file' &&
      ((normalized.includes('/node_modules/jest-runner/') && frame.includes('runTestInternal ')) ||
        (resolvingSource &&
          normalized.includes('/node_modules/@jest/transform/') &&
          frame.includes('ScriptTransformer.transformSource ')) ||
        (normalized.includes('/node_modules/jest-runtime/') &&
          frame.includes('FileCache.readFile')))
    ) {
      event.kind = 'jest-module';
    }
    // Jest canonicalizes the source before transforming it. Associate that
    // probe with its module importer, just like the subsequent source read.
    resolvingSource =
      normalized.includes('/node_modules/jest-util/') && frame.includes('tryRealpath ');
    if (
      event.kind !== 'child' &&
      (normalized.includes('/node_modules/jest-haste-map/') ||
        (normalized.includes('/node_modules/vitest/dist/') &&
          (frame.includes('ModuleTransformService.readFileConcurrently ') ||
            frame.includes('getSpecificationsOptions ') ||
            frame.includes('TestRun.getExternalSourceMap ') ||
            // Older Vitest versions inline the same diagnostic in error parsing.
            (frame.includes('Object.getSourceMap ') &&
              stack.some(
                (line) =>
                  line.includes('parseErrorStacktrace ') &&
                  line.replaceAll('\\', '/').includes('/node_modules/vitest/dist/'),
              )) ||
            frame.includes('getSpecificationDocblock ') ||
            frame.includes('getFileSizes ') ||
            frame.includes('FilesStatsCache.updateStats ') ||
            frame.includes('readFileStats '))) ||
        (normalized.includes('/node_modules/vite/dist/') && frame.includes('loadAndTransform ')) ||
        /\/node_modules\/testfold\/(dist|src)\/instrumentation\/playwright\.[jt]s$/.test(
          normalized,
        ) ||
        path === join(here, 'playwright.js'))
    )
      return frames.size ? [...frames] : undefined;
    if (path.startsWith(here) || /[/\\]src[/\\]instrumentation[/\\](preload|reads)\.ts$/.test(path))
      continue;
    const file = relative(cwd, path).replaceAll('\\', '/');
    if (!file.startsWith('../') && !file.split('/').includes('node_modules')) frames.add(file);
  }
  return [...frames];
}

if (directory && root && ignored) {
  const id = randomUUID();
  const reads = new Set<string>();
  const ledger = join(directory, 'workers');
  const output = join(directory, id + '.jsonl');
  const failed = join(directory, id + '.failed');
  // Commit each unique dependency before the operation. Workers can be terminated
  // by the engine without running exit handlers.
  try {
    writeFileSync(output, '', { flag: 'wx', mode: 0o600 });
    appendFileSync(ledger, id + '\n', { mode: 0o600 });
    const append = (event: string[]) => {
      const line = JSON.stringify(event);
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
    };
    append(['process', String(process.pid), String(process.ppid), ...(tag ? tag.slice(1) : [])]);
    const inputs = workerInputs(root, append);
    Object.defineProperty(process, inputsKey, { value: inputs, configurable: true });
    const record = (kind: string, file: string) => {
      const event = { kind };
      const owner = caller(root, event);
      if (owner) {
        if (owner.length && (kind === 'file' || kind === 'directory'))
          inputs.read(kind === 'directory' ? file + '/' : file);
        const test = inputs.testFile();
        if (test && !owner.includes(test)) owner.push(test);
        append([event.kind, file, ...owner]);
      }
    };
    observeJest(
      root,
      (from, request, target) => append(['resolution', from, request, target]),
      (file) => append(['setup', file]),
    );
    watchReads(resolve(root), record, ignored);
    observeWorkerChildren((pid) => record('child', pid ? String(pid) : ''));
  } catch {
    try {
      writeFileSync(failed, '');
    } catch {
      process.exitCode = 2;
    }
  }
}

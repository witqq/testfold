// Per-isolate counters cannot separate overlapping tests. Records are optional
// evidence: never throw through the framework or publish a partial session.
import { Session, url } from 'node:inspector';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export function callKey(file: string, name: string | string[]) {
  return createHash('sha256')
    .update(JSON.stringify([file, name]))
    .digest('hex');
}

export function observeCalls(root: string, output: string, path?: string) {
  if (url() || process.env.NODE_V8_COVERAGE || process.env.NODE_OPTIONS?.includes('--inspect'))
    return;
  if (!path) return;
  const file = relative(root, path).replaceAll('\\', '/');
  try {
    if (!JSON.parse(readFileSync(join(output, 'files'), 'utf8')).files.includes(file)) return;
  } catch {
    return;
  }
  const session = new Session();
  let elapsed = 0;
  const outside = new Set<string>();
  const tests: Record<string, string[]> = Object.create(null);
  let current: string | undefined;
  let valid = true;
  let started = false;
  const stop = () => {
    try {
      session.disconnect();
    } catch {
      /* already disconnected */
    }
  };
  try {
    session.connect();
    session.post('Profiler.enable', (err) => {
      if (err) {
        valid = false;
        return;
      }
      session.post(
        'Profiler.startPreciseCoverage',
        { callCount: true, detailed: false },
        (error) => {
          started = !error;
        },
      );
    });
  } catch {
    stop();
    return;
  }
  function local(path: string) {
    const file = relative(root, path).replaceAll('\\', '/');
    return isAbsolute(file) || file.startsWith('../') || file.split('/').includes('node_modules')
      ? undefined
      : file;
  }
  function take() {
    const start = performance.now();
    const keys = new Set<string>();
    if (!started || !valid) {
      valid = false;
      return keys;
    }
    let done = false;
    try {
      session.post('Profiler.takePreciseCoverage', (err, data) => {
        if (err || !data) return;
        for (const script of data.result) {
          if (!script.url.startsWith('file:') && !isAbsolute(script.url)) continue;
          const file = local(
            script.url.startsWith('file:') ? fileURLToPath(script.url) : script.url,
          );
          if (!file) continue;
          for (const fn of script.functions)
            if (fn.functionName && fn.ranges[0]?.count) keys.add(callKey(file, fn.functionName));
        }
        done = true;
      });
    } catch {
      valid = false;
    }
    elapsed += performance.now() - start;
    if (!done) valid = false;
    return keys;
  }
  const between = () => {
    for (const key of take()) outside.add(key);
  };
  return {
    before(path?: string, title?: string) {
      if (!path || local(path) !== file || !title || current) {
        valid = false;
        return;
      }
      between();
      current = callKey(file, [title]);
      if (tests[current]) valid = false;
    },
    after() {
      if (!current) {
        valid = false;
        return;
      }
      tests[current] = [...take()];
      current = undefined;
    },
    finish() {
      try {
        between();
        if (valid && !current && Object.keys(tests).length)
          writeFileSync(
            join(output, randomUUID() + '.json'),
            JSON.stringify({ elapsed, tests, outside: [...outside] }),
            { mode: 0o600, flag: 'wx' },
          );
      } catch {
        /* missing evidence keeps file selection */
      } finally {
        stop();
      }
    },
  };
}

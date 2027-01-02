// The preloaded worker owns the journal. Test environments supply their own
// process object (Jest creates one per sandbox) and lifecycle boundaries.
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isAbsolute, relative } from 'node:path';

export const observationGaps = [
  'Environment enumerated',
  'Environment property defined',
  'Environment key deleted',
  'Environment key written',
  'Environment replaced',
  'Late callback',
  'Overlapping files',
  'Ambiguous test lifecycle',
  'Incomplete test inventory',
] as const;
export type ObservationGap = (typeof observationGaps)[number];

export const inputsKey = Symbol.for('testfold.case-inputs');
export const observedEnvironments = new WeakSet<object>();
export type InputObserver = ReturnType<typeof workerInputs>;
export type InputProcess = NodeJS.Process & { [inputsKey]?: InputObserver };
// A potential local target, separate from module loads and actual reads.
export type DeferredImport = [source: string, request: string, target: string];

export function keyDigest(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

function reads() {
  return { keys: new Set<string>(), files: new Set<string>() };
}
export function workerInputs(root: string, append: (event: string[]) => void) {
  let source: string | undefined;
  let common: ReturnType<typeof reads> | undefined;
  let active: ReturnType<typeof reads> | undefined;
  let invalidate: ((reason: ObservationGap) => void) | undefined;
  // Only the test invocation establishes an owner. A callback created by
  // shared setup stays shared even when it fires during another test.
  const context = new AsyncLocalStorage<ReturnType<typeof reads>>();
  function destination() {
    const origin = context.getStore();
    if (origin && origin !== active) {
      invalidate?.('Late callback');
      return;
    }
    return origin ?? common;
  }
  return {
    testFile() {
      return active && context.getStore() === active ? source : undefined;
    },
    read(file: string) {
      destination()?.files.add(file);
    },
    open(
      path: string | undefined,
      target: NodeJS.Process | undefined,
      separator: ' ' | ' > ' = ' ',
    ) {
      if (!path || !target?.env) return;
      const file = relative(root, path).replaceAll('\\', '/');
      if (isAbsolute(file) || file.startsWith('../')) return;
      if (invalidate) {
        invalidate('Overlapping files');
        return;
      }
      const shared = reads();
      const deferred: DeferredImport[] = [];
      const tests = new Map<string, ReturnType<typeof reads>>();
      const env = target.env;
      const gaps = new Set<ObservationGap>();
      let recording = false;
      const lost = (reason: ObservationGap) => {
        gaps.add(reason);
      };
      function note(key: PropertyKey) {
        if (recording || typeof key !== 'string') return;
        recording = true;
        try {
          destination()?.keys.add(key);
        } finally {
          recording = false;
        }
      }
      const proxy = new Proxy(env, {
        get(obj, key, receiver) {
          note(key);
          return Reflect.get(obj, key, receiver);
        },
        has(obj, key) {
          note(key);
          return Reflect.has(obj, key);
        },
        getOwnPropertyDescriptor(obj, key) {
          note(key);
          return Reflect.getOwnPropertyDescriptor(obj, key);
        },
        ownKeys(obj) {
          lost('Environment enumerated');
          return Reflect.ownKeys(obj);
        },
        defineProperty(obj, key, descriptor) {
          lost('Environment property defined');
          return Reflect.defineProperty(obj, key, descriptor);
        },
        deleteProperty(obj, key) {
          lost('Environment key deleted');
          return Reflect.deleteProperty(obj, key);
        },
        set(obj, key, value, receiver): boolean {
          lost('Environment key written');
          // An update through the proxy would define {value} on Node's
          // native env, which requires a full descriptor. Preserve derived receivers.
          return Reflect.set(obj, key, value, receiver === proxy ? obj : receiver);
        },
      });
      try {
        target.env = proxy;
        if (target.env !== proxy) return;
        observedEnvironments.add(proxy);
      } catch {
        return;
      }
      invalidate = lost;
      source = file;
      common = shared;
      return {
        deferred,
        run<T>(name: string | undefined, invoke: () => T): T {
          if (!name || active || tests.has(name)) {
            lost('Ambiguous test lifecycle');
            return invoke();
          }
          active = reads();
          tests.set(name, active);
          return context.run(active, invoke);
        },
        end() {
          if (!active) lost('Ambiguous test lifecycle');
          active = undefined;
        },
        finish() {
          if (active) lost('Ambiguous test lifecycle');
          if (target.env !== proxy) lost('Environment replaced');
          if (target.env === proxy) target.env = env;
          active = undefined;
          invalidate = undefined;
          source = undefined;
          common = undefined;
          if (!tests.size) return;
          const digest = (entry: ReturnType<typeof reads>) => {
            return { files: [...entry.files], keys: [...entry.keys].map(keyDigest) };
          };
          append([
            'inputs',
            file,
            JSON.stringify({
              valid: !gaps.size,
              gaps: gaps.size ? [...gaps] : undefined,
              separator,
              shared: digest(shared),
              deferred: deferred.length ? deferred : undefined,
              cases: [...tests].map(([name, entry]) => [keyDigest(name), digest(entry)]),
            }),
          ]);
        },
      };
    },
  };
}

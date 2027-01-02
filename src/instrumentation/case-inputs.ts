// The preloaded worker owns the journal. Test environments supply their own
// process object (Jest creates one per sandbox) and lifecycle boundaries.
import { createHash } from 'node:crypto';
import { createHook, executionAsyncResource } from 'node:async_hooks';
import { isAbsolute, relative } from 'node:path';

export const inputsKey = Symbol.for('testfold.case-inputs');
export type InputObserver = ReturnType<typeof workerInputs>;
export type InputProcess = NodeJS.Process & { [inputsKey]?: InputObserver };

export function keyDigest(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

function reads() {
  return { keys: new Set<string>(), files: new Set<string>() };
}
export function workerInputs(root: string, append: (event: string[]) => void) {
  let common: ReturnType<typeof reads> | undefined;
  let active: ReturnType<typeof reads> | undefined;
  let invalidate: (() => void) | undefined;
  // A timer or promise started by A may run while the runner is executing B.
  // Preserve the originating case across further continuations without
  // retaining completed resources or treating a hook boundary as proof.
  const owners = new WeakMap<object, ReturnType<typeof reads>>();
  const hook = createHook({
    init(_id, _type, _trigger, resource) {
      const owner = owners.get(executionAsyncResource()) ?? active;
      if (owner) owners.set(resource, owner);
    },
  });
  function destination() {
    const origin = owners.get(executionAsyncResource());
    if (origin && origin !== active) {
      invalidate?.();
      return;
    }
    return active ?? common;
  }
  return {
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
        invalidate();
        return;
      }
      const shared = reads();
      const tests = new Map<string, ReturnType<typeof reads>>();
      const env = target.env;
      let valid = true;
      let recording = false;
      const lost = () => {
        valid = false;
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
          lost();
          return Reflect.ownKeys(obj);
        },
        defineProperty(obj, key, descriptor) {
          lost();
          return Reflect.defineProperty(obj, key, descriptor);
        },
        deleteProperty(obj, key) {
          lost();
          return Reflect.deleteProperty(obj, key);
        },
        set(obj, key, value, receiver) {
          lost();
          return Reflect.set(obj, key, value, receiver);
        },
      });
      try {
        target.env = proxy;
        if (target.env !== proxy) return;
      } catch {
        return;
      }
      invalidate = lost;
      common = shared;
      hook.enable();
      return {
        begin(name?: string) {
          if (!name || active || tests.has(name)) return lost();
          active = reads();
          tests.set(name, active);
        },
        end() {
          if (!active) lost();
          active = undefined;
        },
        finish() {
          hook.disable();
          if (active || target.env !== proxy) lost();
          if (target.env === proxy) target.env = env;
          active = undefined;
          invalidate = undefined;
          common = undefined;
          if (!tests.size) return;
          const digest = (entry: ReturnType<typeof reads>) => {
            return { files: [...entry.files], keys: [...entry.keys].map(keyDigest) };
          };
          append([
            'inputs',
            file,
            JSON.stringify({
              valid,
              separator,
              shared: digest(shared),
              cases: [...tests].map(([name, entry]) => [keyDigest(name), digest(entry)]),
            }),
          ]);
        },
      };
    },
  };
}

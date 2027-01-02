import { randomUUID } from 'node:crypto';
import { isProxy } from 'node:util/types';
import { fileURLToPath } from 'node:url';
import childProcess from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { syncBuiltinESMExports } from 'node:module';
import { observedEnvironments } from './case-inputs.js';

type Observer = (pid?: number | string) => void;
const scoped = new AsyncLocalStorage<Observer>();
let worker: Observer | undefined;
let installed = false;

// Observe in the caller, before a child can replace its environment or
// disable the preload. Never record arguments, stdio or environment values.
// Synchronous exec returns stdout and a shell may introduce intermediate
// processes. Link Node descendants through the existing preload, without
// relying on timestamps, consecutive PIDs or command names.
const preload =
  '--require=' + JSON.stringify(fileURLToPath(new URL('./bootstrap.cjs', import.meta.url)));
const journal = process.env.TESTFOLD_READ_EVENTS;

function taggedEnvironment(env: NodeJS.ProcessEnv, launch: string) {
  if (!env || typeof env !== 'object') return;
  // Node enumerates inherited env keys. Never probe a proxy prototype or
  // replace an existing marker, including one inherited from a parent.
  for (let obj: object | null = env; obj; obj = Object.getPrototypeOf(obj)) {
    if (isProxy(obj) && !observedEnvironments.has(obj)) return;
    if (Object.hasOwn(obj, 'TESTFOLD_PARENT_LAUNCH')) return;
  }
  const events = Object.getOwnPropertyDescriptor(env, 'TESTFOLD_READ_EVENTS')?.value;
  const flags = Object.getOwnPropertyDescriptor(env, 'NODE_OPTIONS')?.value;
  if (
    !events ||
    events !== journal ||
    typeof flags !== 'string' ||
    !(flags === preload || flags.startsWith(preload + ' '))
  )
    return;
  const tagged = Object.create(env, {
    TESTFOLD_PARENT_LAUNCH: {
      value: 'testfold-v1:' + process.pid + ':' + launch,
      enumerable: true,
    },
  });
  return new Proxy(tagged, { get: (target, key) => Reflect.get(target, key, env) });
}

// Node can run user code while normalizing argv. Let Node choose when to copy
// the options and read every property on its original receiver. A fresh target
// lets us add the marker without writing to frozen caller objects.
function tagLaunch(args: unknown[]) {
  if (process.platform === 'win32' || isProxy(args[1])) return;
  const pos = Array.isArray(args[1]) ? 2 : 1;
  const options = args[pos] === undefined ? Object.create(null) : args[pos];
  if (
    args.length > pos + 1 ||
    !options ||
    typeof options !== 'object' ||
    isProxy(options) ||
    Array.isArray(options)
  )
    return;
  let launch: string | undefined;
  let tagged: NodeJS.ProcessEnv | undefined;
  args[pos] = new Proxy(Object.create(null), {
    ownKeys() {
      const keys = Reflect.ownKeys(options);
      if (keys.every((key) => 'value' in Object.getOwnPropertyDescriptor(options, key)!)) {
        const entry = Object.getOwnPropertyDescriptor(options, 'env');
        if (!entry || entry.enumerable) {
          const id = randomUUID();
          tagged = taggedEnvironment(entry?.value ?? process.env, id);
          if (tagged) {
            launch = id;
            if (!entry) keys.push('env');
          }
        }
      }
      return keys;
    },
    getOwnPropertyDescriptor(_, key) {
      if (key === 'env' && tagged) return { enumerable: true, configurable: true };
      const descriptor = Object.getOwnPropertyDescriptor(options, key);
      return descriptor && { ...descriptor, configurable: true };
    },
    get(_, key) {
      return key === 'env' && tagged ? tagged : Reflect.get(options, key);
    },
  });
  return () => launch;
}

function install() {
  if (installed) return;
  installed = true;
  function intercept(target: object, name: string) {
    const api = target as Record<string, (...args: unknown[]) => unknown>;
    api[name] = new Proxy(api[name]!, {
      apply(fn, self, args) {
        const capture = scoped.getStore() ?? worker;
        const launch = capture && worker && name !== 'spawn' ? tagLaunch(args) : undefined;
        let result;
        try {
          result = Reflect.apply(fn, self, args);
          return result;
        } finally {
          const child = name === 'spawn' ? self : name === 'spawnSync' ? result : undefined;
          capture?.(launch?.() ?? (child as { pid?: number } | undefined)?.pid);
        }
      },
    });
  }
  // Async helpers, including util.promisify.custom, share this launch path.
  intercept(childProcess.ChildProcess.prototype, 'spawn');
  for (const name of ['execSync', 'execFileSync', 'spawnSync']) intercept(childProcess, name);
  syncBuiltinESMExports();
}

export function observeWorkerChildren(observer: Observer) {
  install();
  worker = observer;
}

export function duringChildObservation<T>(observer: Observer, call: () => T) {
  install();
  return scoped.run(observer, call);
}

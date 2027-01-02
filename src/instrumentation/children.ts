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

// Node evaluates arguments and copies options before picking the environment.
// Never preselect it if that evaluation can run user code.
function dataOnly(input: object) {
  if (isProxy(input)) return false;
  const descriptors = Object.getOwnPropertyDescriptors(input);
  return Reflect.ownKeys(descriptors).every((key) => 'value' in Reflect.get(descriptors, key));
}
function tagLaunch(args: unknown[]) {
  if (process.platform === 'win32' || isProxy(args[1])) return;
  const pos = Array.isArray(args[1]) ? 2 : 1;
  if (pos === 2 && !dataOnly(args[1] as object)) return;
  const options = args[pos] as import('node:child_process').ExecFileSyncOptions | undefined;
  if (args.length > pos + 1 || (options !== undefined && (!options || typeof options !== 'object')))
    return;
  if (options && !dataOnly(options)) return;
  const entry = options && Object.getOwnPropertyDescriptor(options, 'env');
  if (options && 'env' in options && (!entry?.enumerable || !('value' in entry))) return;
  const env = entry?.value ?? process.env;
  if (
    typeof env !== 'object' ||
    (isProxy(env) && !observedEnvironments.has(env)) ||
    'TESTFOLD_PARENT_LAUNCH' in env
  )
    return;
  const events = Object.getOwnPropertyDescriptor(env, 'TESTFOLD_READ_EVENTS')?.value;
  const flags = Object.getOwnPropertyDescriptor(env, 'NODE_OPTIONS')?.value;
  if (
    !events ||
    events !== process.env.TESTFOLD_READ_EVENTS ||
    typeof flags !== 'string' ||
    !(flags === preload || flags.startsWith(preload + ' '))
  )
    return;
  const launch = randomUUID();
  // Node enumerates inherited environment properties too. Keep the caller's
  // options and environment untouched, including frozen objects.
  const tagged = Object.create(env, {
    TESTFOLD_PARENT_LAUNCH: {
      value: 'testfold-v1:' + process.pid + ':' + launch,
      enumerable: true,
    },
  });
  // Keep the original receiver for own and inherited accessors.
  args[pos] = {
    ...options,
    env: new Proxy(tagged, {
      get: (target, key) => Reflect.get(target, key, env),
    }),
  };
  return launch;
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
          capture?.(launch ?? (child as { pid?: number } | undefined)?.pid);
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

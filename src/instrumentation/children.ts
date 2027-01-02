import childProcess from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { syncBuiltinESMExports } from 'node:module';

type Observer = () => void;
const scoped = new AsyncLocalStorage<Observer>();
let worker: Observer | undefined;
let installed = false;

// Observe in the caller, before a child can replace its environment or
// disable the preload. Never inspect or persist arguments, stdio or env.
function install() {
  if (installed) return;
  installed = true;
  function intercept(target: object, name: string) {
    const api = target as Record<string, (...args: unknown[]) => unknown>;
    api[name] = new Proxy(api[name]!, {
      apply(fn, self, args) {
        (scoped.getStore() ?? worker)?.();
        return Reflect.apply(fn, self, args);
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

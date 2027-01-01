import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';

// Use the running Jest installation's resolution, including mapper order,
// workspace exports and custom extensions. Never load the configuration again.
export function observeJest(
  root: string,
  record: (from: string, request: string, target: string) => void,
  setup: (file: string) => void,
) {
  const local = (path: string) => {
    if (!isAbsolute(path)) return;
    const file = relative(root, path).split(sep).join('/');
    if (!file.startsWith('../') && !isAbsolute(file) && !file.split('/').includes('node_modules'))
      return file;
    return undefined;
  };
  try {
    const entry = realpathSync(process.argv[1]!);
    if (
      !/\/node_modules\/(?:jest(?:-cli)?\/bin\/jest|jest-worker\/build\/processChild)\.js$/.test(
        entry.replaceAll('\\', '/'),
      )
    )
      return;
    const runtime = createRequire(entry).resolve('jest-runtime');
    // Capture the evaluated configuration. A setup module can also have
    // an ordinary test importer, and its name can be computed at runtime.
    const Runtime = createRequire(entry)(runtime).default;
    if (typeof Runtime?.createResolver !== 'function') return;
    Runtime.createResolver = new Proxy(Runtime.createResolver, {
      apply(fn: (...args: unknown[]) => unknown, self, args) {
        const result = Reflect.apply(fn, self, args);
        const config = args[0] as Record<string, unknown>;
        for (const key of [
          'setupFiles',
          'setupFilesAfterEnv',
          'globalSetup',
          'globalTeardown',
          'testEnvironment',
        ]) {
          for (const name of [config?.[key]].flat()) {
            const file = typeof name === 'string' && local(name);
            if (file) setup(file);
          }
        }
        return result;
      },
    });
    const resolver = createRequire(runtime)('jest-resolve').default.prototype;
    for (const method of ['resolveModule', 'resolveModuleAsync']) {
      if (typeof resolver[method] !== 'function') continue;
      resolver[method] = new Proxy(resolver[method], {
        apply(
          fn: (from: string, name: string, ...args: unknown[]) => string | Promise<string>,
          self,
          args: [string, string, ...unknown[]],
        ) {
          const result = Reflect.apply(fn, self, args);
          const save = (target: string) => {
            const from = local(args[0]),
              to = local(target);
            if (from && to) record(from, createHash('sha256').update(args[1]).digest('hex'), to);
            return target;
          };
          return typeof result === 'string' ? save(result) : result.then(save);
        },
      });
    }
  } catch {
    // Missing optional evidence leaves the corresponding edge unresolved.
  }
}

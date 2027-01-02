import { observeHttp } from './http.js';
import { inputsKey, type InputProcess } from './case-inputs.js';
import { observeCalls } from './calls.js';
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
    const output = process.env.TESTFOLD_CALL_EVENTS;
    // Check the actual transform, not a spelling in a configuration file.
    function standardTransform([, path, options]: [string, string, Record<string, unknown>?]) {
      try {
        const require = createRequire(entry);
        if (path === require.resolve('babel-jest')) return !Object.keys(options ?? {}).length;
        if (path !== require.resolve('@swc/jest')) return false;
        const jsc = options?.jsc as Record<string, unknown> | undefined;
        return (
          Object.keys(options ?? {}).every((k) => ['jsc', 'module', 'sourceMaps'].includes(k)) &&
          Object.keys(jsc ?? {}).every((k) => ['parser', 'target', 'transform'].includes(k)) &&
          // The SWC Jest adapter inserts this flag during initialization.
          (!jsc?.transform || JSON.stringify(jsc.transform) === '{"hidden":{"jest":true}}')
        );
      } catch {
        return false;
      }
    }
    const observer = (process as InputProcess)[inputsKey];
    // Jest runs setupFiles before registering its test hooks. Start at sandbox
    // initialization so their reads stay separate from individual cases.
    const active = new WeakMap<object, ReturnType<NonNullable<typeof observer>['open']>>();
    if (observer && typeof Runtime.prototype.installGetBuiltinModule === 'function') {
      const dir = process.env.TESTFOLD_COVERAGE_DIR;
      const http = dir && process.env.NODE_ENV === 'test' ? observeHttp(dir) : undefined;
      Runtime.prototype.installGetBuiltinModule = new Proxy(
        Runtime.prototype.installGetBuiltinModule,
        {
          apply(fn: () => void, self, args: []) {
            const result = Reflect.apply(fn, self, args);
            const env = self._environment;
            const inputs = observer.open(self._testPath, env?.global?.process);
            if (inputs) {
              active.set(self, inputs);
              type Block = { name: string; parent?: Block };
              const handle = env.handleTestEvent;
              env.handleTestEvent = function (
                event: {
                  name: string;
                  hook?: { type: string; fn: (...args: unknown[]) => unknown };
                  test: {
                    fn: (...args: unknown[]) => unknown;
                    name: string;
                    parent?: Block;
                  };
                },
                state: unknown,
              ) {
                const hook = event.hook;
                if (event.name === 'run_finish') http?.finishFile();
                if (http && (hook?.type === 'beforeAll' || hook?.type === 'afterAll')) {
                  const file = local(self._testPath);
                  if (file && event.name === 'hook_start') {
                    hook.fn = new Proxy(hook.fn, {
                      apply(original, receiver, parameters) {
                        return http.run(file, undefined, () =>
                          Reflect.apply(original, receiver, parameters),
                        );
                      },
                    });
                  }
                  if (file && (event.name === 'hook_success' || event.name === 'hook_failure'))
                    http.end();
                }
                if (event.name === 'test_fn_start' && typeof event.test.fn === 'function') {
                  const names = [event.test.name];
                  for (let parent = event.test.parent; parent?.parent; parent = parent.parent)
                    names.unshift(parent.name);
                  const title = names.join(' ');
                  const file = local(self._testPath);
                  event.test.fn = new Proxy(event.test.fn, {
                    apply(original, receiver, parameters) {
                      const invoke = () =>
                        inputs.run(title, () => Reflect.apply(original, receiver, parameters));
                      return http && file ? http.run(file, names, invoke) : invoke();
                    },
                  });
                }
                if (event.name === 'test_fn_success' || event.name === 'test_fn_failure')
                  http?.end();
                return handle?.call(this, event, state);
              };
            }
            return result;
          },
        },
      );
    }
    if (typeof Runtime.prototype.setGlobalsForRuntime === 'function') {
      type Globals = {
        beforeEach(fn: () => void): void;
        afterEach(fn: () => void): void;

        expect: { getState(): { testPath?: string; currentTestName?: string } };
      };
      Runtime.prototype.setGlobalsForRuntime = new Proxy(Runtime.prototype.setGlobalsForRuntime, {
        apply(fn: (globals: Globals) => void, self, args: [Globals]) {
          const result = Reflect.apply(fn, self, args);
          const [api] = args;
          const runtime = self as {
            _testPath?: string;
            _environment?: { global?: { process?: NodeJS.Process } };
            teardown(): void;
            _globalConfig?: { collectCoverage?: boolean };
            _config?: {
              transform?: Parameters<typeof standardTransform>[0][];
              setupFiles?: string[];
              setupFilesAfterEnv?: string[];
            };
          };
          if (typeof runtime.teardown !== 'function') return result;
          const inputs = active.get(runtime);
          const trace =
            output &&
            runtime._config?.transform?.every(standardTransform) &&
            !runtime._globalConfig?.collectCoverage &&
            !runtime._config?.setupFiles?.length &&
            !runtime._config?.setupFilesAfterEnv?.length
              ? observeCalls(root, output, runtime._testPath)
              : undefined;
          if (trace || inputs) {
            api.beforeEach(() => {
              const state = api.expect.getState();
              trace?.before(state.testPath, state.currentTestName);
            });
            api.afterEach(() => {
              trace?.after();
              inputs?.end();
            });
            // Jest runs afterAll in registration order. Runtime teardown
            // follows the last user hook, including hooks in nested suites.
            const teardown = runtime.teardown.bind(runtime);
            runtime.teardown = () => {
              inputs?.finish();
              trace?.finish();
              return teardown();
            };
          }
          return result;
        },
      });
    }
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

import { observeHttp } from './http.js';
import { inputsKey, keyDigest, type InputProcess, type DeferredImport } from './case-inputs.js';
import { observeCalls } from './calls.js';
import { createRequire } from 'node:module';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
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
    // Keep our own reads out of the application's filesystem journal.
    const read = readFileSync;
    const resolver = createRequire(runtime)('jest-resolve').default.prototype;
    const resolveEsm = resolver.resolveModuleAsync;
    // Check the actual transform, not a spelling in a configuration file.
    type Transform = [string, string, Record<string, unknown>?];
    function standardTransform([, path, options]: Transform, from = entry) {
      try {
        const require = createRequire(from);
        if (from === entry && path === require.resolve('babel-jest'))
          return !Object.keys(options ?? {}).length;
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
    // Another module in this sandbox may have loaded the same target.
    // Identify the caller by its VM module, not by the target's presence.
    function watchImports(loader?: { dynamicImport?: (...args: unknown[]) => unknown }) {
      if (!output || typeof loader?.dynamicImport !== 'function') return;
      const calls = new WeakMap<object, Set<string>>();
      let valid = true;
      const hook = new Proxy(loader.dynamicImport, {
        apply(fn, receiver, args) {
          const [name, issuer] = args;
          if (issuer && typeof issuer === 'object' && typeof name === 'string') {
            if (!calls.has(issuer)) calls.set(issuer, new Set());
            calls.get(issuer)!.add(name);
          } else valid = false;
          return Reflect.apply(fn, receiver, args);
        },
      });
      if (!Reflect.set(loader, 'dynamicImport', hook)) return;
      return (issuer: object, name: string) =>
        valid && loader.dynamicImport === hook && !calls.get(issuer)?.has(name);
    }
    // Use the same issuer, resolver and ESM conditions as a real import, but
    // bypass our resolution recorder. A lookup must never stand in for a load.
    async function deferredImports(
      self: {
        _testPath: string;
        _config: {
          resolver?: string;
          automock?: boolean;
          resetModules?: boolean;
          projects?: unknown[];
          transform: Transform[];
          extensionsToTreatAsEsm: string[];
        };
        _resolution: { resolver: unknown; esmResolveOptions: { conditions: string[] } };
        registries: { esModuleRegistry: Map<string, { status: string }> };
      },
      results: DeferredImport[],
      dormant: NonNullable<ReturnType<typeof watchImports>>,
    ) {
      try {
        const config = self._config;
        const transform = config.transform[0];
        const resolution = self._resolution;
        if (
          !output ||
          config.automock ||
          config.resetModules ||
          config.resolver ||
          config.projects?.length ||
          !resolution.esmResolveOptions.conditions.includes('import') ||
          !config.extensionsToTreatAsEsm.includes('.ts') ||
          config.transform.length !== 1 ||
          !transform ||
          !standardTransform(transform, self._testPath) ||
          (transform[2]?.jsc as { parser?: { syntax?: string } })?.parser?.syntax !==
            'typescript' ||
          (transform[2]?.module as { type?: string })?.type !== 'es6'
        )
          return;
        const registry = self.registries.esModuleRegistry;
        const matchesTransform = new RegExp(transform[0]);
        const { deferred } = JSON.parse(read(join(output, 'files'), 'utf8')) as {
          deferred: [string, string, number, number][];
        };
        const sources = new Map<string, string>();
        const seen = new Set<string>();
        for (const [file, id, start, end] of deferred) {
          const path = resolve(root, file);
          const issuer = registry.get(pathToFileURL(path).href);
          if (
            local(path) !== file ||
            !matchesTransform.test(path) ||
            issuer?.status !== 'evaluated'
          )
            continue;
          const key = file + ':' + id;
          if (seen.has(key)) continue;
          seen.add(key);
          if (!sources.has(file)) sources.set(file, read(path, 'utf8'));
          const name = sources.get(file)!.slice(start, end);
          if (keyDigest(name) !== id || !dormant(issuer, name)) continue;
          const target = await resolveEsm.call(
            resolution.resolver,
            path,
            name,
            resolution.esmResolveOptions,
          );
          const to = local(target);
          const loaded = registry.get(pathToFileURL(target).href);
          if (to && (!loaded || loaded.status === 'evaluated') && dormant(issuer, name))
            results.push([file, id, to]);
        }
      } catch {
        // A missing module, unsupported runtime or incomplete manifest leaves
        // the corresponding dependency unresolved.
        results.length = 0;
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
              const dormant = watchImports(self.esmLoader);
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
                const handled = handle?.call(this, event, state);
                if (event.name === 'run_finish' && dormant)
                  return Promise.resolve(handled).then(() =>
                    deferredImports(self, inputs.deferred, dormant),
                  );
                return handled;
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
            runtime._config?.transform?.every((t: Transform) => standardTransform(t)) &&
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

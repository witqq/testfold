import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, lstatSync, existsSync } from 'node:fs';
import { relative, resolve, join, sep, matchesGlob } from 'node:path';
import { isBuiltin, createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import type { Node } from 'typescript';
import type { Check, Policy } from './engine.js';
import type { SuiteResult } from '../config/types.js';

export const frameworkKeys = [
  'setupFiles',
  'setupFilesAfterEnv',
  'globalSetup',
  'globalTeardown',
  'moduleNameMapper',
  'testEnvironment',
  'testRunner',
  'resolver',
  'alias',
  'baseUrl',
  'paths',
  'invalid JSON',
] as const;
type FrameworkKey = (typeof frameworkKeys)[number];
const sharedKey = (key: string): key is FrameworkKey =>
  key !== 'invalid JSON' && (frameworkKeys as readonly string[]).includes(key);

export interface Inputs {
  files: Record<string, string>;
  edges: Record<string, string[]>;
  unknown: string[];
  base: string[];
  settings?: Record<string, FrameworkKey>;
}
const source = /\.[cm]?[jt]sx?$/i;
const globalInput =
  /(^|\/)(?:\.env|.*config\b|.*lock\b|package\.json|Dockerfile|compose\.|.*setup\b|.*teardown\b|.*\.(?:test|spec)\.|.*\.d\.ts$)/i;
function walk(
  cwd: string,
  artifacts: string | undefined,
  visit: (path: string, file: string, regular: boolean) => void,
  directory?: (file: string) => void,
) {
  const scan = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // Before config load, another run may be rotating its artifact tree.
      // The authoritative scan after loading never tolerates missing inputs.
      if (artifacts === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name),
        file = relative(cwd, path).replaceAll('\\', '/');
      if (
        path === artifacts ||
        ['.git', 'node_modules'].includes(entry.name) ||
        ['agent_temp_files_local', 'moira-ws', '.agent-status', 'claude-temp-files'].includes(file)
      )
        continue;
      if (entry.isDirectory()) {
        directory?.(file);
        scan(path);
      } else visit(path, file, entry.isFile());
    }
  };
  if (artifacts === cwd) throw Error('artifactsDir must be separate from the project root');
  scan(cwd);
}

// Only the CLI can attest that its config was imported between these checks.
// Record metadata before loading, when the artifact directory is still unknown.
export function watchConfigLoad(cwd: string, configPath: string) {
  const before = new Map<string, bigint>();
  const stamp = (path: string) => lstatSync(path, { bigint: true }).ctimeNs;
  const initial = stamp(configPath);
  walk(cwd, undefined, (path) => {
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (info) before.set(path, info.ctimeNs);
  });
  return (artifacts: string) => {
    const changed = () => {
      throw Error('Project inputs changed while loading configuration. Run again.');
    };
    if (stamp(configPath) !== initial) changed();
    walk(cwd, artifacts, (path) => {
      if (before.get(path) !== stamp(path)) changed();
      before.delete(path);
    });
    for (const path of before.keys())
      if (!path.startsWith(artifacts + sep) && path !== artifacts) changed();
  };
}
export const cliLoads = new WeakMap<object, ReturnType<typeof watchConfigLoad>>();
export function snapshot(cwd: string, artifacts: string, base?: string, previous?: Inputs): Inputs {
  const files: Inputs['files'] = Object.create(null),
    edges: Inputs['edges'] = Object.create(null),
    unknown: string[] = [];
  walk(
    cwd,
    artifacts,
    (path, file, regular) => {
      if (regular) files[file] = createHash('sha256').update(readFileSync(path)).digest('hex');
      else unknown.push('*');
    },
    (file) => {
      files[file + '/'] = createHash('sha256').update('directory').digest('hex');
    },
  );
  for (const name of ['.package-lock.json', '.modules.yaml', '.yarn-state.yml']) {
    const file = 'node_modules/' + name,
      path = resolve(cwd, file);
    if (existsSync(path) && lstatSync(path).isFile())
      files[file] = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  // Check configuration keys, never package names or arbitrary text values.
  const settings: Record<string, FrameworkKey> = Object.create(null);
  function sharedJson(value: unknown): FrameworkKey | undefined {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (sharedKey(key)) return key;
      const nested = sharedJson(child);
      if (nested) return nested;
    }
    return undefined;
  }
  for (const f of Object.keys(files)) {
    if (!/\.jsonc?$/i.test(f) || /lock\.json$/.test(f) || f.startsWith('node_modules/')) continue;
    const content = readFileSync(resolve(cwd, f), 'utf8');
    try {
      const json = JSON.parse(content);
      const config = /(^|\/)package\.json$/.test(f)
        ? [json.jest, json.vitest, json.playwright]
        : json;
      const key = sharedJson(config);
      if (key) {
        settings[f] = key;
        unknown.push('shared-config');
      }
    } catch {
      if (globalInput.test(f)) {
        settings[f] = 'invalid JSON';
        unknown.push('shared-config');
      }
    }
  }
  const baseFiles = base
    ? execFileSync(
        'git',
        [
          'diff',
          '--relative',
          '--name-only',
          '-z',
          '--no-renames',
          '--end-of-options',
          base,
          '--',
          '.',
        ],
        { cwd, encoding: 'utf8' },
      )
        .split('\0')
        .filter(Boolean)
    : [];
  const stable =
    previous &&
    !Object.keys(files).some((f) => globalInput.test(f) && previous.files[f] !== files[f]) &&
    Object.keys(previous.files).length === Object.keys(files).length &&
    Object.keys(files).every((f) => Object.hasOwn(previous.files, f));
  for (const file of Object.keys(files)) {
    if (!source.test(file)) continue;
    // This classification is invariant across all nodes of a parsed source.
    const global = globalInput.test(file);
    if (!global && stable && previous.files[file] === files[file] && previous.edges[file]) {
      edges[file] = previous.edges[file];
      if (previous.unknown.includes(file)) unknown.push(file);
      if (previous.unknown.includes('settings:' + file)) unknown.push('settings:' + file);
      if (previous.settings?.[file]) settings[file] = previous.settings[file]!;
      continue;
    }
    const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');
    const path = resolve(cwd, file),
      ast = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
    const imports = new Set<string>();
    if ((ast as typeof ast & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length)
      unknown.push(file);
    function add(n?: Node) {
      if (!n || !ts.isStringLiteralLike(n)) {
        unknown.push(file);
        return;
      }
      const spec = n.text;
      if (!spec.startsWith('.')) {
        if (isBuiltin(spec)) return;
        // Bare imports can point to workspace packages or compiler aliases.
        try {
          const target = createRequire(path).resolve(spec);
          if (!target.replaceAll('\\', '/').includes('/node_modules/')) unknown.push(file);
        } catch {
          unknown.push(file);
        }
        return;
      }
      const target = ts.resolveModuleName(
        spec,
        path,
        {
          allowJs: true,
          resolveJsonModule: true,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
        },
        ts.sys,
      ).resolvedModule?.resolvedFileName;
      const exact = relative(cwd, resolve(path, '..', spec)).replaceAll('\\', '/');
      for (const suffix of [
        '',
        '.ts',
        '.tsx',
        '.js',
        '.jsx',
        '.mjs',
        '.mts',
        '.cjs',
        '.cts',
        '.json',
        '/index.js',
        '/index.ts',
      ])
        if (Object.hasOwn(files, exact + suffix)) imports.add(exact + suffix);
      const key = target && relative(cwd, target).replaceAll('\\', '/');
      if (key && Object.hasOwn(files, key)) imports.add(key);
      else unknown.push(file);
    }
    function visit(n: Node) {
      if (global && !file.startsWith('test-runner.config.') && ts.isStringLiteralLike(n)) {
        const value = n.text.replace(/^<rootDir>\//, '');
        if (Object.hasOwn(files, value)) imports.add(value);
        if (/^(?:\.|<rootDir>)/.test(n.text)) {
          const local = relative(cwd, resolve(path, '..', value)).replaceAll('\\', '/');
          if (Object.hasOwn(files, local)) imports.add(local);
        }
      }
      const key =
        ts.isPropertyAssignment(n) ||
        ts.isShorthandPropertyAssignment(n) ||
        ts.isMethodDeclaration(n)
          ? n.name.getText(ast).replace(/['"]/g, '')
          : global && ts.isIdentifier(n)
            ? n.text
            : undefined;
      if (key && sharedKey(key)) {
        settings[file] ??= key;
        unknown.push('settings:' + file);
      }
      if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference))
        add(n.moduleReference.expression);
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ['glob', 'globEager', 'context', 'resolve'].includes(n.expression.name.text) &&
        /^(?:import\.meta|require)$/.test(n.expression.expression.getText(ast))
      )
        unknown.push(file);
      if (ts.isImportDeclaration(n) || (ts.isExportDeclaration(n) && n.moduleSpecifier))
        add(n.moduleSpecifier);
      if (
        ts.isCallExpression(n) &&
        (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(n.expression) && n.expression.text === 'require'))
      )
        add(n.arguments[0]);
      ts.forEachChild(n, visit);
    }
    visit(ast);
    edges[file] = [...imports];
  }
  return { files, edges, unknown: [...new Set(unknown)], base: baseFiles, settings };
}

export interface Index {
  inputs: Inputs;
  environment: string;
  tests: Check[];
  reads: Record<string, string[]>;
  hits: Record<string, string[]>;
  incomplete: boolean;
  pending: string[];
  pendingFiles?: string[];
}
export interface Plan {
  reason: string;
  cause?: NonNullable<SuiteResult['selection']>['cause'];
  selected?: Check[];
  rediscover?: string[];
  reused: number;
  skipped: number;
}
export const full = (reason: string, cause?: Plan['cause']): Plan => ({
  reason,
  cause,
  reused: 0,
  skipped: 0,
});
export function choose(
  state: Index | undefined,
  inputs: Inputs,
  environment: string,
  policy: Policy,
  isolatedTests?: string,
): Plan {
  if (!state) return full('Cold index');
  if (state.environment !== environment) return full('Environment or config changed');
  if (
    inputs.unknown.includes('*') ||
    state.inputs.unknown.includes('*') ||
    state.tests.some((t) => !Object.hasOwn(inputs.files, t.file))
  )
    return full('Unsupported filesystem entry');
  const before = state.inputs,
    dirty = new Set(
      [...Object.keys(inputs.files), ...Object.keys(before.files)].filter(
        (f) => inputs.files[f] !== before.files[f],
      ),
    );
  for (const f of inputs.base) dirty.add(f);
  const rediscover = new Set<string>(state.pendingFiles);
  const chosen = new Set([
    ...state.pending,
    ...state.tests.filter((t) => t.status === 'failed').map((t) => t.id),
  ]);
  const reasons = chosen.size ? ['failed or unfinished'] : [];
  if (dirty.size) {
    if (
      isolatedTests &&
      !state.incomplete &&
      [...dirty].every(
        (f) =>
          matchesGlob(f, isolatedTests) &&
          state.tests.some((t) => t.file === f) &&
          ![before, inputs].some((g) => Object.values(g.edges).some((list) => list.includes(f))) &&
          !state.reads[f]?.some((reader) => reader && reader !== f) &&
          !state.tests.some((t) => t.file !== f && state.hits[t.id]?.includes(f)) &&
          !policy.rules?.some((r) => matchesGlob(f, r.input)),
      )
    ) {
      for (const t of state.tests)
        if (dirty.has(t.file)) {
          chosen.add(t.id);
          rediscover.add(t.file);
        }
      reasons.push(...dirty);
    } else {
      for (const graph of [inputs, before]) {
        if (!graph.unknown.includes('shared-config')) continue;
        const file = Object.keys(graph.settings ?? {}).find((f) => /\.jsonc?$/i.test(f));
        return full(
          'Shared setup or custom resolution',
          file ? { file, setting: graph.settings?.[file] } : undefined,
        );
      }

      if (state.incomplete) return full('Incomplete coverage');
      const reach = new Map<string, Set<string>>();
      function closure(root: string) {
        if (reach.has(root)) return reach.get(root)!;
        const seen = new Set([root]);
        for (const f of seen)
          for (const graph of [before, inputs])
            if (Object.hasOwn(graph.edges, f))
              for (const dep of graph.edges[f] ?? []) seen.add(dep);
        reach.set(root, seen);
        return seen;
      }
      const tests = new Set(state.tests.map((t) => t.file));
      const traversed = new Set(
        state.tests
          .flatMap((t) => [t.file, ...(state.hits[t.id] ?? [])])
          .flatMap((f) => [...closure(f)]),
      );
      const globals = Object.keys(inputs.files).filter(
        (f) =>
          (globalInput.test(f) || !traversed.has(f)) &&
          source.test(f) &&
          !tests.has(f) &&
          !/(test|spec)\.[cm]?[jt]sx?$/.test(f),
      );
      const unresolved = new Set([...before.unknown, ...inputs.unknown]);
      const setting = [...unresolved].find((x) => x.startsWith('settings:'));
      if (setting) {
        const file = setting.slice('settings:'.length);
        return full('Shared framework settings', {
          file,
          setting: inputs.settings?.[file] ?? before.settings?.[file],
        });
      }
      for (const file of globals) {
        if (!globalInput.test(file)) continue;
        const dependency = [...closure(file)].find((dep) => unresolved.has(dep));
        if (dependency) return full('Unresolved shared configuration', { file, dependency });
      }
      for (const file of globals) {
        const dependency = [...dirty].find((changed) => closure(file).has(changed));
        if (dependency) return full('Global dependency changed', { file, dependency });
      }
      const roots = state.tests.map((t) => [t.file, ...(state.hits[t.id] ?? [])].map(closure));
      for (const [i, groups] of roots.entries()) {
        for (const group of groups) {
          const dependency = [...unresolved].find((f) => group.has(f));
          if (dependency)
            return full('Unresolved dependency', { file: state.tests[i]!.file, dependency });
        }
      }
      for (const file of dirty) {
        if (
          !Object.hasOwn(before.files, file) ||
          !Object.hasOwn(inputs.files, file) ||
          globalInput.test(file) ||
          state.tests.some((t) => t.file === file)
        )
          return full('Inventory or global input: ' + file);
        const readers = Object.hasOwn(state.reads, file) ? state.reads[file]! : [];
        const runtime = new Set<number>();
        for (const owner of readers) {
          const consumers = roots.flatMap((groups, i) =>
            groups.some((set) => set.has(owner)) ? [i] : [],
          );
          if (!consumers.length) return full('Shared filesystem read: ' + file);
          for (const i of consumers) runtime.add(i);
        }
        const matched = state.tests.filter(
          (t, i) =>
            runtime.has(i) ||
            roots[i]!.some((s) => s.has(file)) ||
            policy.rules?.some(
              (rule) => matchesGlob(file, rule.input) && matchesGlob(t.file, rule.tests),
            ),
        );
        if (!matched.length || matched.some((t) => t.status === 'skipped'))
          return full('Unknown impact: ' + file);
        for (const t of matched) {
          chosen.add(t.id);
          if (
            (readers.length > 0 && runtime.has(state.tests.indexOf(t))) ||
            closure(t.file).has(file) ||
            policy.rules?.some(
              (rule) => matchesGlob(file, rule.input) && matchesGlob(t.file, rule.tests),
            )
          )
            rediscover.add(t.file);
        }
        reasons.push(file);
      }
    }
  }
  const selected = withGroups(state.tests, chosen, policy);
  return {
    selected,
    rediscover: [...rediscover],
    reason: reasons.join(', ') || 'Inputs unchanged',
    reused: state.tests.filter((t) => t.status === 'passed' && !selected.includes(t)).length,
    skipped: state.tests.filter((t) => t.status === 'skipped' && !selected.includes(t)).length,
  };
}

export function withGroups(all: Check[], ids: Set<string>, policy: Policy) {
  const groups = new Set(
    all
      .filter(
        (t) =>
          ids.has(t.id) &&
          (policy.groupByFile || all.some((other) => other.file === t.file && other.blocked)),
      )
      .map((t) => t.file),
  );
  return all.filter(
    (t) => ids.has(t.id) || (groups.has(t.file) && (t.status !== 'skipped' || t.blocked)),
  );
}

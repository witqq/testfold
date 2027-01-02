import { shape, type Shape, type Trace } from './functions.js';
import { isRunnerConfig, nodeTestCommand } from '../config/defaults.js';
import { fixedLoader, fixedRequire } from './fixed-require.js';
import { environmentNames, environmentScan } from './environment.js';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, lstatSync, existsSync } from 'node:fs';
import { relative, resolve, join, sep, matchesGlob } from 'node:path';
import { isBuiltin, createRequire, findPackageJSON } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import type { Node } from 'typescript';
import { framework, type Check, type Policy } from './engine.js';
import type { Suite, SuiteResult } from '../config/types.js';
import type { DeferredImport } from '../instrumentation/case-inputs.js';
import type { ViteGraph } from './vite.js';

const frameworkLoaders = new Set([
  'requireActual',
  'requireMock',
  'createMockFromModule',
  'importActual',
  'importMock',
]);
const frameworkPackages = new Set(['vitest', '@jest/globals']);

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

interface ModuleRequest {
  staticImport?: boolean;
  literal?: [number, number];
  id: string;
  line: number;
  kind: string;
  target?: string;
}

export interface Inputs {
  shapes?: Record<string, Shape>;
  files: Record<string, string>;
  edges: Record<string, string[]>;
  unknown: string[];
  unsupported?: string;
  unsupportedEntries?: string[];
  base: string[];
  shared?: string[];
  sharedUnknown?: boolean;
  sharedChild?: boolean;
  settings?: Record<string, FrameworkKey>;
  /** Uncertainty that a transformed ESM graph cannot resolve. */
  opaque?: string[];
  nativeRequests?: string[];
  requests?: Record<string, ModuleRequest[]>;
  /** Erased TypeScript imports, unless the same pair also has a value edge. */
  typeOnly?: Record<string, string[]>;
  /** Names only. Dynamic sites are tracked separately so a computed key cannot hide literal reads. */
  envReads?: Record<string, string[] | null>;
  dynamicSites?: Record<string, { line: number; kind: string }[]>;
}
const compilerConfig = /(^|\/)(?:ts|js)config(?:\.[^/]+)?\.json$/i;
const source = /\.[cm]?[jt]sx?$/i;
const protectedInput =
  /(^|\/)(?:\.env|.*config\b|.*lock\b|package\.json|Dockerfile|compose\.|.*setup\b|.*teardown\b|.*\.d\.ts$)/i;
const globalInput = new RegExp(protectedInput.source + '|\\.(?:test|spec)\\.', 'i');
// Brackets and parentheses are common in literal route filenames.
// Only a star opts new declarations into pattern matching.
function declaredMatch(file: string, pattern: string) {
  return pattern.includes('*') ? matchesGlob(file, pattern) : file === pattern;
}

function ruleMatches(file: string, pattern: string) {
  return file === pattern || matchesGlob(file, pattern);
}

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
      if (path === artifacts || entry.name === '.git' || entry.name === 'node_modules') continue;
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
export const cliLoads = new WeakMap<
  object,
  { verify: ReturnType<typeof watchConfigLoad>; reads: import('./shared.js').SharedReads }
>();
function fingerprints(cwd: string, artifacts: string) {
  const files: Inputs['files'] = Object.create(null),
    unsupportedEntries: string[] = [];
  const fingerprint = (path: string) =>
    createHash('sha256').update(String(lstatSync(path).mode) + '\0');
  files['./'] = fingerprint(cwd).digest('hex');
  walk(
    cwd,
    artifacts,
    (path, file, regular) => {
      if (regular) files[file] = fingerprint(path).update(readFileSync(path)).digest('hex');
      else {
        unsupportedEntries.push(file);
      }
    },
    (file) => {
      files[file + '/'] = fingerprint(join(cwd, file)).digest('hex');
    },
  );
  for (const name of ['.package-lock.json', '.modules.yaml', '.yarn-state.yml']) {
    const file = 'node_modules/' + name,
      path = resolve(cwd, file);
    if (existsSync(path) && lstatSync(path).isFile())
      files[file] = fingerprint(path).update(readFileSync(path)).digest('hex');
  }
  return { files, unsupportedEntries };
}

// Checkpoints and final validation need the same bytes and modes, never a new graph.
export function changedInput(cwd: string, artifacts: string, before: Inputs) {
  const { files, unsupportedEntries } = fingerprints(cwd, artifacts);
  const prior = before.unsupportedEntries ?? [];
  return (
    unsupportedEntries.find((file, i) => file !== prior[i]) ??
    prior[unsupportedEntries.length] ??
    Object.keys(before.files).find((f) => before.files[f] !== files[f]) ??
    Object.keys(files).find((f) => !Object.hasOwn(before.files, f))
  );
}

export function snapshot(
  cwd: string,
  artifacts: string,
  base?: string,
  previous?: Inputs,
  config?: { file?: string; prepare: boolean },
  candidates?: Set<string>,
): Inputs {
  const preparationConfig = config?.prepare ? config.file : undefined;
  const { files, unsupportedEntries } = fingerprints(cwd, artifacts);
  const unsupported = unsupportedEntries[0];
  const edges: Inputs['edges'] = Object.create(null);
  const unknown: string[] = unsupported ? ['*'] : [];
  // Check configuration keys, never package names or arbitrary text values.
  let customCompiler = Object.keys(files).some((f) =>
    /(^|\/)(babel\.config\.|\.babelrc|\.swcrc)/.test(f),
  );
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
  // Extended configs need not contain "config" in their names. Use the
  // compiler's own JSONC and extends resolution, without scanning source trees.
  for (const f of Object.keys(files)) {
    let compilerJson: unknown;
    if (compilerConfig.test(f)) {
      const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');
      const path = resolve(cwd, f);
      const config = ts.readJsonConfigFile(path, ts.sys.readFile);
      const parsed = ts.parseJsonSourceFileConfigFileContent(
        config,
        { ...ts.sys, readDirectory: () => [] },
        resolve(path, '..'),
        {},
        path,
      );
      // Use the compiler's JSONC result for settings as well. Retain the
      // strict fallback for malformed inputs and non-compiler JSON files.
      const diagnostics = (config as typeof config & { parseDiagnostics?: unknown[] })
        .parseDiagnostics;
      if (diagnostics?.length === 0) compilerJson = parsed.raw;
      const deps = (config.extendedSourceFiles ?? []).map((dep) =>
        relative(cwd, dep).split(sep).join('/'),
      );
      edges[f] = deps.filter((dep) => Object.hasOwn(files, dep));
      // An empty include set is intentional here.
      if (
        deps.length !== edges[f].length ||
        parsed.errors.some((e) => e.code !== 18003 && e.code !== 18002)
      )
        unknown.push(f);
    }
    if (!/\.jsonc?$/i.test(f) || /lock\.json$/.test(f) || f.startsWith('node_modules/')) continue;
    const content = readFileSync(resolve(cwd, f), 'utf8');
    try {
      const json = compilerJson ?? JSON.parse(content);
      if (/(^|\/)package\.json$/.test(f) && json?.babel) customCompiler = true;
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
  const shapes: Record<string, Shape> = Object.create(null);
  const packages = new Map<string, string | undefined>();
  const opaque = new Set<string>();
  const nativeRequests = new Set<string>();
  const requests: NonNullable<Inputs['requests']> = Object.create(null);
  const typeOnly: Record<string, string[]> = Object.create(null);
  const envReads: NonNullable<Inputs['envReads']> = Object.create(null);
  const dynamicSites: NonNullable<Inputs['dynamicSites']> = Object.create(null);
  let scan: ReturnType<typeof environmentScan> | undefined;
  const stable =
    previous?.envReads &&
    !Object.keys(files).some((f) => globalInput.test(f) && previous.files[f] !== files[f]) &&
    Object.keys(previous.files).length === Object.keys(files).length &&
    Object.keys(files).every((f) => Object.hasOwn(previous.files, f));
  for (const file of Object.keys(files)) {
    if (!source.test(file)) continue;
    // This classification is invariant across all nodes of a parsed source.
    const global = protectedInput.test(file);
    const testSource = !customCompiler && candidates && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
    if (
      !global &&
      !testSource &&
      file !== preparationConfig &&
      stable &&
      previous.opaque &&
      previous.typeOnly &&
      previous.files[file] === files[file] &&
      previous.edges[file]
    ) {
      edges[file] = previous.edges[file];
      if (previous.shapes?.[file]) shapes[file] = previous.shapes[file]!;
      if (Object.hasOwn(previous.envReads!, file)) envReads[file] = previous.envReads![file]!;
      if (previous.dynamicSites?.[file]) dynamicSites[file] = previous.dynamicSites[file]!;
      if (previous.typeOnly[file]) typeOnly[file] = previous.typeOnly[file]!;
      if (previous.unknown.includes(file)) unknown.push(file);
      if (previous.unknown.includes('settings:' + file)) unknown.push('settings:' + file);
      if (previous.settings?.[file]) settings[file] = previous.settings[file]!;
      if (previous.opaque.includes(file)) opaque.add(file);
      if (previous.nativeRequests?.includes(file)) nativeRequests.add(file);
      if (previous.requests?.[file]) requests[file] = previous.requests[file]!;
      continue;
    }
    const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');
    const path = resolve(cwd, file),
      ast = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
    // Only direct, synchronous test registrations can currently be
    // reconciled with a complete inventory without executing discovery.
    if (
      testSource &&
      ast.statements.some(
        (s) =>
          ts.isExpressionStatement(s) &&
          ts.isCallExpression(s.expression) &&
          ts.isIdentifier(s.expression.expression) &&
          ['test', 'it'].includes(s.expression.expression.text) &&
          s.expression.arguments.length === 2 &&
          ts.isStringLiteralLike(s.expression.arguments[0]!) &&
          ts.isArrowFunction(s.expression.arguments[1]!) &&
          !s.expression.arguments[1].modifiers?.length,
      )
    )
      candidates.add(file);
    const imports = new Set<string>();
    const types = new Set<string>();
    if ((ast as typeof ast & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) {
      opaque.add(file);
      unknown.push(file);
    }
    function mark(node: Node | undefined, kind: string) {
      envReads[file] ??= null;
      const line = node ? ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1 : 0;
      (dynamicSites[file] ??= []).push({ line, kind });
    }
    let factoryCalls: Set<Node> | undefined;
    let loader: ReturnType<typeof fixedRequire> | undefined;
    function add(n?: Node, native = false, erased = false, esmImport = false, deferred = false) {
      const targets = erased ? types : imports;
      if (!n || !ts.isStringLiteralLike(n)) {
        unknown.push(file);
        opaque.add(file);
        // The target can execute code outside the scanned tree, including
        // spawning a child whose environment reads are hidden in a string.
        if (!erased) mark(n, 'Unresolved module loader');
        return;
      }
      const spec = n.text;
      // esbuild resolves entry points and stdin imports in a Go service.
      // Neither Vite transformations nor Node fs events cover those reads.
      function externalBuild() {
        unknown.push(file);
        opaque.add(file);
        mark(n, 'External bundler inputs: esbuild');
      }
      if (!erased && /^esbuild(?:\/|$)/.test(spec)) return externalBuild();
      function unresolvedImport() {
        unknown.push(file);
        if (native) nativeRequests.add(file);
        (requests[file] ??= []).push({
          staticImport: esmImport || erased,
          literal:
            deferred && file.endsWith('.ts') && /^(?:@[\w.-]+\/)?[\w-]+(?:\/[\w.-]+)*$/.test(spec)
              ? [n!.getStart(ast) + 1, n!.getEnd() - 1]
              : undefined,
          id: createHash('sha256').update(spec).digest('hex'),
          line: ast.getLineAndCharacterOfPosition(n!.getStart(ast)).line + 1,
          kind: erased
            ? 'Type-only import'
            : spec.startsWith('.')
              ? 'Relative import'
              : 'Bare import',
        });
      }
      if (!erased && /^(?:node:)?module$/.test(spec)) {
        const fixed = (loader ??= fixedRequire(ts, ast, file, files))(n);
        if (fixed?.native) {
          opaque.add(file);
          mark(fixed.native, 'Native addon via createRequire');
          return;
        }
        if (fixed?.requests?.length) {
          for (const call of fixed.calls) (factoryCalls ??= new Set()).add(call);
          unknown.push(file);
          (requests[file] ??= []).push(...fixed.requests);
          for (const request of fixed.requests) imports.add(request.target);
          // Keep the file in the automatic scan. The individual requests
          // supply source locations even when only some of them ran.
          if (!Object.hasOwn(envReads, file)) envReads[file] = [];
          return;
        }
      }
      // A native loader or another process can enter project code outside
      // the static module graph, even without a recorded filesystem read.
      if (!erased && /^(?:node:)?(?:child_process|worker_threads|cluster|vm|module)$/.test(spec))
        mark(n, 'Execution API: ' + spec);
      if (!erased && /^(?:node:)?module$/.test(spec)) opaque.add(file);
      if (!esmImport && !erased && ['process', 'node:process'].includes(spec))
        mark(n, 'Process module');
      if (!esmImport && !erased && frameworkPackages.has(spec)) mark(n, 'Framework module');

      if (!spec.startsWith('.')) {
        if (isBuiltin(spec)) return;
        // Bare imports can point to workspace packages or compiler aliases.
        try {
          const target = createRequire(path).resolve(spec);
          if (!target.replaceAll('\\', '/').includes('/node_modules/')) {
            unresolvedImport();
          } else if (!erased) {
            // npm aliases can install the same package under a different name.
            const manifest = findPackageJSON(pathToFileURL(target));
            if (manifest) {
              if (!packages.has(manifest))
                packages.set(manifest, JSON.parse(readFileSync(manifest, 'utf8')).name);
              if (packages.get(manifest) === 'esbuild') externalBuild();
            }
          }
        } catch {
          unresolvedImport();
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
        if (Object.hasOwn(files, exact + suffix)) targets.add(exact + suffix);
      const key = target && relative(cwd, target).replaceAll('\\', '/');
      if (key && Object.hasOwn(files, key)) {
        if (/\.d\.[cm]?ts$/i.test(key) && key !== exact) types.add(key);
        else targets.add(key);
      } else {
        unresolvedImport();
      }
    }
    const environmentNodes: Node[] = [];
    const frameworkObjects = new Set(['jest', 'vi', 'vitest']);
    for (const statement of ast.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteralLike(statement.moduleSpecifier) ||
        statement.importClause?.isTypeOnly ||
        !frameworkPackages.has(statement.moduleSpecifier.text)
      )
        continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) frameworkObjects.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings))
        for (const part of bindings.elements)
          if (frameworkObjects.has((part.propertyName ?? part.name).text))
            frameworkObjects.add(part.name.text);
    }
    const processImport = ast.statements.some(
      (n) =>
        ts.isImportDeclaration(n) &&
        ts.isStringLiteralLike(n.moduleSpecifier) &&
        ['process', 'node:process'].includes(n.moduleSpecifier.text),
    );
    const typeSpecifiers = new Set<Node>();
    const inventoryPatterns = new Set<Node>();
    let factories: Node[] | undefined;
    function visit(n: Node, parent?: Node, preparing = false) {
      if (
        file === preparationConfig &&
        (ts.isPropertyAssignment(n) || ts.isMethodDeclaration(n)) &&
        (ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name)) &&
        n.name.text === 'beforeSnapshot' &&
        (ts.isMethodDeclaration(n) ||
          ts.isArrowFunction(n.initializer) ||
          ts.isFunctionExpression(n.initializer))
      )
        preparing = true;
      if (ts.isImportClause(n)) return;
      // Jest testMatch and the active Testfold config's files declare
      // inventory. Actual imports and reads remain edges.
      if (
        global &&
        ts.isPropertyAssignment(n) &&
        (ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name)) &&
        (n.name.text === 'testMatch' || (file === config?.file && n.name.text === 'files')) &&
        ts.isArrayLiteralExpression(n.initializer)
      )
        for (const pattern of n.initializer.elements)
          if (ts.isStringLiteralLike(pattern)) inventoryPatterns.add(pattern);
      // Framework loaders bypass require/import in the caller. Use the same
      // target classification even when the framework was imported under an alias.
      const member = ts.isPropertyAccessExpression(n)
        ? n.name.text
        : ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)
          ? n.argumentExpression.text
          : undefined;
      if (member && frameworkLoaders.has(member)) {
        add(
          parent && ts.isCallExpression(parent) && parent.expression === n
            ? parent.arguments[0]
            : undefined,
          true,
        );
      }
      if (ts.isBindingElement(n) && parent && ts.isObjectBindingPattern(parent)) {
        const name = n.propertyName ?? n.name;
        if (
          (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) &&
          frameworkLoaders.has(name.text)
        )
          add(undefined, true);
      }
      if (
        (ts.isIdentifier(n) &&
          (processImport || environmentNames.has(n.text) || frameworkObjects.has(n.text))) ||
        (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) ||
        member === 'env' ||
        member === 'process'
      )
        environmentNodes.push(n);
      if (
        (ts.isCallExpression(n) || ts.isNewExpression(n)) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === 'createRequire'
      )
        (factories ??= []).push(n);
      if (
        global &&
        !isRunnerConfig(file) &&
        ts.isStringLiteralLike(n) &&
        !typeSpecifiers.has(n) &&
        !inventoryPatterns.has(n)
      ) {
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
          : undefined;
      const builtInEnvironment =
        key === 'testEnvironment' &&
        ts.isPropertyAssignment(n) &&
        ts.isStringLiteralLike(n.initializer) &&
        n.initializer.text === 'node';
      if (key && sharedKey(key) && !builtInEnvironment) {
        settings[file] ??= key;
        unknown.push('settings:' + file);
      }
      if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference))
        add(n.moduleReference.expression, true, n.isTypeOnly);
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ['glob', 'globEager', 'context', 'resolve'].includes(n.expression.name.text) &&
        /^(?:import\.meta|require)$/.test(n.expression.expression.getText(ast))
      ) {
        unknown.push(file);
        if (
          !n.expression.name.text.startsWith('glob') ||
          !n.arguments[0] ||
          !ts.isStringLiteralLike(n.arguments[0])
        )
          opaque.add(file);
      }
      if (ts.isImportDeclaration(n) || (ts.isExportDeclaration(n) && n.moduleSpecifier)) {
        const erased = ts.isImportDeclaration(n) ? n.importClause?.isTypeOnly : n.isTypeOnly;
        if (erased && n.moduleSpecifier) typeSpecifiers.add(n.moduleSpecifier);
        add(n.moduleSpecifier, false, erased, ts.isImportDeclaration(n));
      }
      if (
        ts.isCallExpression(n) &&
        (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(n.expression) && n.expression.text === 'require'))
      ) {
        // The CLI observes literal local imports in preparation before it
        // snapshots. A branch for a different suite need not load at all.
        const arg = n.arguments[0];
        if (
          !preparing ||
          n.expression.kind !== ts.SyntaxKind.ImportKeyword ||
          !arg ||
          !ts.isStringLiteralLike(arg) ||
          !arg.text.startsWith('.')
        )
          add(
            arg,
            n.expression.kind !== ts.SyntaxKind.ImportKeyword,
            false,
            false,
            n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments.length === 1,
          );
      }
      ts.forEachChild(n, (child) => visit(child, n, preparing));
    }
    visit(ast);
    if (factories?.some((n) => !factoryCalls?.has(n))) opaque.add(file);
    (scan ??= environmentScan(ts, envReads)).add(
      ast,
      file,
      environmentNodes,
      frameworkObjects,
      mark,
    );
    const erased = [...types].filter((f) => !imports.has(f));
    if (erased.length) typeOnly[file] = erased;
    edges[file] = [...imports, ...erased];
    if (candidates && !opaque.has(file)) {
      const parsed = shape(ts, ast, file);
      if (parsed) shapes[file] = parsed;
    }
  }
  scan?.flush();
  return {
    files,
    edges,
    unknown: [...new Set(unknown)],
    base: baseFiles,
    shapes,
    settings,
    opaque: [...opaque],
    nativeRequests: [...nativeRequests],
    requests,
    typeOnly,
    envReads,
    dynamicSites,
    unsupported,
    unsupportedEntries,
  };
}

export interface CaseReads {
  keys: string[];
  files: string[];
}
export interface Index {
  serviceRevision?: string;
  serviceSources?: string[];
  served?: string[];
  observationGaps?: Record<string, import('../instrumentation/case-inputs.js').ObservationGap[]>;
  caseReads?: Record<
    string,
    { shared: CaseReads; tests: Record<string, CaseReads>; deferred?: DeferredImport[] }
  >;
  calls?: Trace;
  vitest?: ViteGraph;
  missingViteGraph?: boolean;
  unresolvedRead?: string;
  unresolvedReads?: string[];
  incompleteJournal?: boolean;
  children?: Record<string, string[]>;
  watches?: Record<string, string[]>;
  resolutions?: Record<string, Record<string, string[]>>;
  jestSetup?: string[];
  inputs: Inputs;
  environment: string;
  configuration: string;
  variables?: string[];
  observedValues?: Record<string, string>;
  tests: Check[];
  reads: Record<string, string[]>;
  hits: Record<string, string[]>;
  incomplete: boolean;
  pending: string[];
  pendingFiles?: string[];
}
// A previous unfiltered run supplies the inventory, runtime reads and
// framework setup. Undefined means the whole project remains in scope.
export function environmentScope(
  state: Index | undefined,
  inputs: Inputs,
  suite: Suite,
  policy: Policy,
  runnerConfig?: string,
) {
  if (
    !state ||
    !state.tests.length ||
    state.incomplete ||
    state.missingViteGraph ||
    state.unresolvedRead ||
    policy.adapter ||
    policy.external
  )
    return;
  const { command, type } = suite;
  const engine = framework(command);
  if (
    type === 'node'
      ? command !== nodeTestCommand
      : (type !== 'jest' && type !== 'vitest') || !engine || engine === 'playwright'
  )
    return;
  const vite = state.vitest;
  if (engine === 'vitest' && !vite) return;
  const tests = new Set(state.tests.map((t) => t.file));
  const shared = new Set<string>(state.jestSetup);
  if (runnerConfig) shared.add(runnerConfig);
  if (vite) for (const file of [...vite.config, ...vite.setup]) shared.add(file);
  const explicit = command.match(/(?:^|\s)--config(?:=|\s+)([^\s]+)/)?.[1];
  if (explicit) shared.add(explicit.replace(/^\.\//, ''));
  for (const file of Object.keys(inputs.files)) {
    if (
      (!explicit && engine === 'jest' && /^jest\.config\./.test(file)) ||
      (!runnerConfig && isRunnerConfig(file)) ||
      policy.inputs?.some((p) => declaredMatch(file, p)) ||
      policy.rules?.some((rule) => ruleMatches(file, rule.input))
    )
      shared.add(file);
  }
  const graphs = inputs === state.inputs ? [inputs] : [state.inputs, inputs];
  for (const graph of graphs) {
    if (!graph.envReads || graph.sharedUnknown || graph.unknown.includes('*')) return;
    for (const file of graph.shared ?? []) shared.add(file);
  }
  const roots = new Set([...tests, ...shared, ...Object.keys(vite?.edges ?? {})]);
  const parents = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  function edge(from: string, to: string) {
    roots.add(to);
    const links = parents.get(to) ?? new Set<string>();
    links.add(from);
    if (!children.has(from)) children.set(from, new Set());
    children.get(from)!.add(to);
    parents.set(to, links);
  }
  for (const t of state.tests) for (const file of state.hits[t.id] ?? []) edge(t.file, file);
  for (const [file, readers] of Object.entries(state.reads)) {
    roots.add(file);
    for (const reader of readers) {
      if (!reader) shared.add(file);
      else {
        roots.add(reader);
        edge(reader, file);
      }
    }
  }
  // Union old and current edges. A newly reachable module matters before
  // it has ever appeared in coverage or a worker read journal.
  const unresolved = new Set(graphs.flatMap((graph) => graph.unknown));
  const opaque = new Set(
    graphs.flatMap((graph) => [
      ...(graph.opaque ?? []),
      ...(vite ? (graph.nativeRequests ?? []) : []),
    ]),
  );
  const gaps = new Set<string>();
  const deferred = new Map<string, Map<string, Map<string, string>>>();
  if (engine === 'jest' && !state.incompleteJournal) {
    for (const [owner, reads] of Object.entries(state.caseReads ?? {})) {
      for (const [file, id, target] of reads.deferred ?? []) {
        if (!Object.hasOwn(inputs.files, target)) continue;
        if (!deferred.has(file)) deferred.set(file, new Map());
        const requests = deferred.get(file)!;
        if (!requests.has(id)) requests.set(id, new Map());
        const targets = requests.get(id)!;
        targets.set(owner, targets.has(owner) ? '' : target);
      }
    }
  }
  const candidates = new Set<string>();
  const verified = new Set<ModuleRequest>();
  // Fixed loaders require the same tree. For deferred lookups, reconsider
  // existing data files only after all possible readers are known.
  function dataEdits(previous: Inputs) {
    if (inputs.base.length) return false;
    if (inputs === previous) return [];
    const before = previous.files;
    const paths = Object.keys(inputs.files);
    if (paths.length !== Object.keys(before).length) return false;
    const edits: string[] = [];
    for (const path of paths) {
      if (!Object.hasOwn(before, path)) return false;
      if (before[path] === inputs.files[path]) continue;
      if (
        path.endsWith('/') ||
        source.test(path) ||
        globalInput.test(path) ||
        /\.jsonc?$/i.test(path)
      )
        return false;
      edits.push(path);
    }
    return edits;
  }
  let edits: string[] | false | undefined;
  for (const file of roots) {
    if (file === './') continue;
    const observed = engine === 'jest' ? state.resolutions?.[file] : undefined;
    const fixed = inputs.requests?.[file]?.filter((r) => r.kind === fixedLoader);
    const lazy = engine === 'jest' && inputs.requests?.[file]?.some((r) => r.literal);
    if (((fixed?.length && observed) || lazy) && !opaque.has(file)) {
      edits ??= dataEdits(state.inputs);
      if (edits && !edits.length && fixed && observed) {
        for (const request of fixed) {
          const { id, target } = request;
          const paths = observed[id];
          if (
            target &&
            paths?.length === 1 &&
            paths[0] === target &&
            state.reads[target]?.includes(file)
          )
            verified.add(request);
        }
      }
    }
    // Keep type dependencies for source edits. An explicit import type
    // cannot execute module code, so it needs no runtime resolution.
    const resolved = graphs.every((graph) => {
      const names = graph.requests?.[file];
      return (
        !!names?.length &&
        names.every(({ id, kind }) => kind === 'Type-only import' || observed?.[id]?.length === 1)
      );
    });
    if (
      !Object.hasOwn(inputs.files, file) ||
      opaque.has(file) ||
      fixed?.some((request) => !verified.has(request)) ||
      (unresolved.has(file) && !resolved && !(vite && Object.hasOwn(vite.edges, file)))
    )
      gaps.add(file);
    if (observed)
      for (const paths of Object.values(observed)) for (const dep of paths) edge(file, dep);
    // A lookup is a possible edge, never a witnessed load. Keep the gap
    // until ownership has been computed over the entire graph.
    const lookups = deferred.get(file);
    if (
      edits &&
      lazy &&
      gaps.has(file) &&
      !opaque.has(file) &&
      !inputs.nativeRequests?.includes(file) &&
      inputs.requests?.[file]?.every((r) => r.literal && !observed?.[r.id]?.length)
    ) {
      candidates.add(file);
      for (const targets of lookups?.values() ?? [])
        for (const target of targets.values()) if (target) edge(file, target);
    }
    for (const graph of graphs)
      if (Object.hasOwn(graph.edges, file))
        for (const dep of graph.edges[file] ?? [])
          if (!graph.typeOnly?.[file]?.includes(dep)) edge(file, dep);
    if (vite && Object.hasOwn(vite.edges, file))
      for (const dep of vite.edges[file] ?? []) edge(file, dep);
  }
  // A known caller cannot vouch for a second reader with no path to any
  // suite root. Mark detached readers before traversing their dependencies.
  const reached = new Set([...tests, ...shared]);
  for (const parent of reached) for (const child of children.get(parent) ?? []) reached.add(child);
  // Resolve only requested inputs. A shared path takes precedence over a
  // known test reader, even when both routes point at the same dependency.
  function ownership(file: string, changed?: Set<string>) {
    const seen = new Set([file]);
    const owners: string[] = [];
    const sharedBy: string[] = [];
    for (const f of seen) {
      if (tests.has(f)) owners.push(f);
      if (shared.has(f)) sharedBy.push(f);
      for (const parent of parents.get(f) ?? []) seen.add(parent);
    }
    const scope = sharedBy.length
      ? 'suite'
      : !owners.length || [...seen].some((f) => !reached.has(f) || changed?.has(f))
        ? 'unknown'
        : 'files';
    return { scope, owners, sharedBy: sharedBy.length ? sharedBy : undefined } as const;
  }
  const isolated = (engine === 'jest' || !!vite?.isolated) && policy.unit !== 'command';
  const incomplete = new Set(
    state.tests
      .filter(
        (t) =>
          t.status !== 'passed' ||
          t.attempts.length !== 1 ||
          !state.caseReads?.[t.file]?.tests[t.id],
      )
      .map((t) => t.file),
  );
  const unconfirmed = new Map<string, string[]>();
  if (
    isolated &&
    candidates.size &&
    edits &&
    edits.every(
      (path) =>
        !roots.has(path) &&
        !graphs.some((graph) =>
          Object.values(graph.typeOnly ?? {}).some((deps) => deps.includes(path)),
        ),
    )
  ) {
    for (const file of candidates) {
      const { scope, owners } = ownership(file);
      const lookups = inputs.requests![file]!.map((r) => deferred.get(file)?.get(r.id));
      // Never borrow a sibling's lookup. Disagreement invalidates the
      // whole group, while a missing record only invalidates its owner.
      const missing =
        scope !== 'files' ||
        lookups.some((targets) => !targets || new Set(targets.values()).size !== 1)
          ? owners
          : owners.filter(
              (owner) => incomplete.has(owner) || lookups.some((targets) => !targets?.get(owner)),
            );
      if (scope !== 'files' || missing.length) unconfirmed.set(file, missing);
      else gaps.delete(file);
    }
  }
  const gapOwners = new Set<string>();
  const localGaps =
    isolated &&
    [...gaps].every((file) => {
      const reader = ownership(file);
      if (reader.scope !== 'files') return false;
      for (const path of unconfirmed.get(file) ?? reader.owners) gapOwners.add(path);
      return true;
    });
  // Child launches are recorded separately by the preloaded worker.
  // An import alone is insufficient evidence that a process executed.
  const untrackedReaders = new Map<string, string[]>();
  function untracked(file: string, kind?: string) {
    if (kind === 'Computed process environment key') return untrackedReaders.get(file);
    if (kind !== 'Execution API: node:child_process' && kind !== 'Execution API: child_process')
      return;
    if (!isolated || !localGaps || state?.incompleteJournal) return;
    const reader = ownership(file);
    if (reader.scope !== 'files') return;
    return reader.owners.filter((owner) => incomplete.has(owner));
  }
  return {
    roots,
    untracked,
    verified,
    untrackedReaders,
    changedReaders: new Set<string>(),
    compilerOwners: new Map<string, string[]>(),
    uncertain: gaps.values().next().value,
    gaps,
    ownership,
    isolated,
    localGaps,
    gapOwners,
    unconfirmed,
  };
}

export const journalFailure = 'Incomplete read journal';

// Keep every possible reader of an unresolved nested preset in the run.
// The graph unites previous and current edges. A changed path on the way
// to a reader cannot establish that the set of consumers stayed the same.
function compilerConsumers(
  file: string,
  scope: NonNullable<ReturnType<typeof environmentScope>>,
  dirty: Set<string>,
  before: Inputs,
  inputs: Inputs,
) {
  const directory = file.slice(0, file.lastIndexOf('/') + 1);
  if (
    !directory ||
    !scope.localGaps ||
    dirty.has(file) ||
    !before.unknown.includes(file) ||
    !inputs.unknown.includes(file)
  )
    return;
  // A sibling compiler may inherit the preset outside this directory.
  if (
    [before, inputs].some((graph) =>
      Object.entries(graph.edges).some(
        ([path, deps]) => compilerConfig.test(path) && deps.includes(file),
      ),
    )
  )
    return;
  const owners = new Set<string>();
  for (const path of scope.roots) {
    if (path !== file && !(path.startsWith(directory) && source.test(path))) continue;
    const readers = scope.ownership(path, dirty);
    if (readers.scope !== 'files') return;
    for (const owner of readers.owners) owners.add(owner);
  }
  return owners.size ? owners : undefined;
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
export function handlerImports(state: Index, inputs: Inputs, file: string) {
  if (!state.serviceRevision || !state.served?.includes(file)) return;
  const before = state.inputs;
  const prior = before.requests?.[file];
  const current = inputs.requests?.[file];
  if (
    prior?.length &&
    current?.length === prior.length &&
    ![inputs, before].some((g) => g.opaque?.includes(file) || g.nativeRequests?.includes(file)) &&
    current.every(
      (req, i) => req.staticImport === prior[i]?.staticImport && req.id === prior[i]?.id,
    )
  )
    return current.every((req) => req.staticImport) ? 'static' : 'pending';
  return undefined;
}

export function choose(
  state: Index | undefined,
  inputs: Inputs,
  current: Pick<Index, 'environment' | 'configuration'>,
  policy: Policy,
  isolatedTests?: string,
  runnerConfig?: string,
  dynamic?: Plan['cause'],
  scope?: ReturnType<typeof environmentScope>,
): Plan {
  for (const graph of [inputs, state?.inputs])
    if (graph?.unknown.includes('*'))
      return full('Unsupported filesystem entry', {
        file: graph.unsupported ?? '*',
        setting: graph === inputs ? 'current snapshot' : 'previous snapshot',
      });
  if (!state) return full('Cold index');
  if (state.configuration !== current.configuration)
    return full('Configuration or runtime changed');
  if (state.incompleteJournal) return full(journalFailure);
  if (dynamic)
    return full(
      dynamic.setting === 'Observed child process' ? dynamic.setting : 'Dynamic environment access',
      dynamic,
    );
  if (current !== state && state.watches) return full('Active filesystem watcher');
  if (current !== state && scope?.changedReaders.size) return full('Observed environment changed');
  if (state.environment !== current.environment) return full('Declared environment changed');
  const missing = state.tests.find((t) => !Object.hasOwn(inputs.files, t.file));
  if (missing) return full('Test file removed', { file: missing.file });
  const before = state.inputs,
    dirty = new Set(
      [...Object.keys(inputs.files), ...Object.keys(before.files)].filter(
        (f) => inputs.files[f] !== before.files[f],
      ),
    );
  const command = policy.unit === 'command';
  if (
    command &&
    (state.pending.length ||
      state.pendingFiles?.length ||
      state.tests.some((t) => t.status !== 'passed'))
  )
    return full('Failed, skipped or unfinished command');
  const vite = state.vitest;
  for (const f of inputs.base) dirty.add(f);
  // Directory permissions also affect readers of every descendant.
  const directory = [...dirty].find((f) => f.endsWith('/'));
  if (directory) return full('Directory changed', { file: directory });
  const rediscover = new Set<string>(state.pendingFiles);
  const chosen = new Set([
    ...state.pending,
    ...state.tests.filter((t) => t.status === 'failed').map((t) => t.id),
  ]);
  // Files in a shared worker can communicate through cached module state.
  // A reader of the value need not import the file that initialized it.
  if (vite && !vite.isolated && (dirty.size || chosen.size || rediscover.size))
    return full('Vitest files share a worker context');
  let cause: Plan['cause'];
  const reasons = chosen.size ? ['failed or unfinished'] : [];
  if (scope?.unconfirmed.size) {
    if (!scope.localGaps) return full('Incomplete dependency graph');
    for (const check of state.tests) {
      if (!scope.gapOwners.has(check.file)) continue;
      chosen.add(check.id);
      rediscover.add(check.file);
    }
    reasons.push('Incomplete dependency graph');
  }
  if (state.missingViteGraph) return full('Incomplete Vitest dependency graph');
  if (state.unresolvedRead)
    return full('Unresolved filesystem read', { file: state.unresolvedRead });
  if (state.incomplete) return full('Incomplete coverage');
  if (dirty.size) {
    if (before.sharedUnknown || inputs.sharedUnknown) return full('Incomplete Testfold reads');
    const common = [...(before.shared ?? []), ...(inputs.shared ?? [])].find((f) => dirty.has(f));
    if (
      !common &&
      !policy.inputs?.length &&
      !policy.independent?.length &&
      isolatedTests &&
      !vite &&
      [...dirty].every(
        (f) =>
          matchesGlob(f, isolatedTests) &&
          state.tests.some((t) => t.file === f) &&
          ![before, inputs].some((g) => Object.values(g.edges).some((list) => list.includes(f))) &&
          !state.reads[f]?.some((reader) => reader && reader !== f) &&
          !state.tests.some((t) => t.file !== f && state.hits[t.id]?.includes(f)) &&
          !policy.rules?.some((r) => ruleMatches(f, r.input)),
      )
    ) {
      for (const t of state.tests)
        if (dirty.has(t.file)) {
          chosen.add(t.id);
          rediscover.add(t.file);
        }
      reasons.push(...dirty);
    } else {
      for (const graph of vite ? [] : [inputs, before]) {
        if (!graph.unknown.includes('shared-config')) continue;
        // A command opts into declaring all its inputs. Stable resolver
        // settings cannot by themselves invalidate an unrelated edit.
        if (
          (command || scope?.isolated) &&
          !Object.values(graph.settings ?? {}).includes('invalid JSON') &&
          !Object.keys(graph.settings ?? {}).some((path) => dirty.has(path))
        )
          continue;
        // Report the owning compiler config when a command inherits a changed preset.
        if (command && !Object.values(graph.settings ?? {}).includes('invalid JSON')) {
          for (const [file, presets] of Object.entries(graph.edges)) {
            if (!compilerConfig.test(file)) continue;
            const dependency = presets.find((preset) => dirty.has(preset));
            if (dependency) return full('Compiler configuration changed', { file, dependency });
          }
        }
        const configs = Object.keys(graph.settings ?? {}).filter((f) => /\.jsonc?$/i.test(f));
        const file = configs.find((f) => dirty.has(f)) ?? configs[0];
        return full(
          'Shared setup or custom resolution',
          file ? { file, setting: graph.settings?.[file] } : undefined,
        );
      }

      const reach = new Map<string, Set<string>>();
      function expand(seen: Set<string>) {
        for (const f of seen) {
          if (scope && state?.resolutions && Object.hasOwn(state.resolutions, f))
            for (const paths of Object.values(state.resolutions[f]!))
              for (const dep of paths) seen.add(dep);
          if (vite && Object.hasOwn(vite.edges, f)) for (const dep of vite.edges[f]!) seen.add(dep);
          for (const graph of [before, inputs])
            if (Object.hasOwn(graph.edges, f))
              for (const dep of graph.edges[f] ?? []) {
                if ((vite || scope?.isolated) && graph.typeOnly?.[f]?.includes(dep)) continue;
                seen.add(dep);
              }
        }
        return seen;
      }
      function closure(root: string) {
        if (reach.has(root)) return reach.get(root)!;
        const seen = expand(new Set([root]));
        reach.set(root, seen);
        return seen;
      }
      // Expand all declared roots together. A broad input glob may cover
      // thousands of modules with overlapping dependency trees.
      const declared = policy.inputs?.length
        ? expand(
            new Set(
              Object.keys(inputs.files).filter((f) =>
                policy.inputs!.some((pattern) => declaredMatch(f, pattern)),
              ),
            ),
          )
        : undefined;
      const own = [...dirty].find((f) => declared?.has(f));
      if (own) return full('Declared suite input', { file: own });
      const tests = new Set(state.tests.map((t) => t.file));
      const roots = state.tests.map((t) => [t.file, ...(state.hits[t.id] ?? [])].map(closure));
      const traversed = new Set<string>();
      if (!vite && !scope?.isolated && !command)
        for (const members of reach.values()) for (const file of members) traversed.add(file);
      // Compiler presets can have arbitrary names. Their recorded edges
      // outrank independence even when there is no Vite project.
      if (scope?.isolated || vite || command || policy.independent?.length) {
        for (const file of Object.keys(inputs.files).filter((f) => compilerConfig.test(f))) {
          // A sibling application can inherit an unavailable compiler preset.
          // Only ancestor configs of Vite inputs can affect their transforms.
          const directory = file.slice(0, file.lastIndexOf('/') + 1);
          if (
            (inputs.unknown.includes(file) || before.unknown.includes(file)) &&
            (!vite && scope?.isolated
              ? [...scope.roots].some((f) => source.test(f) && f.startsWith(directory))
              : !vite ||
                [...Object.keys(vite.edges), ...vite.config].some((f) => f.startsWith(directory)))
          ) {
            const owners =
              !vite && !command && scope?.isolated
                ? compilerConsumers(file, scope, dirty, before, inputs)
                : undefined;
            if (!owners || !scope) return full('Unresolved compiler configuration', { file });
            scope.compilerOwners.set(file, [...owners]);
            for (const test of state.tests) {
              if (!owners.has(test.file)) continue;
              chosen.add(test.id);
              rediscover.add(test.file);
            }
            reasons.push('Unresolved compiler configuration: ' + file);
          }
          const dependency = [...dirty].find((changed) => closure(file).has(changed));
          if (dependency) return full('Compiler configuration changed', { file, dependency });
        }
      }
      if (vite) {
        for (const file of vite.config) {
          if (dirty.has(file)) return full('Vitest configuration changed', { file });
        }
        for (const file of vite.setup) {
          const dependency = [...dirty].find((changed) => closure(file).has(changed));
          if (dependency)
            return full('Vitest setup dependency changed', {
              file,
              setting: vite.globalSetup.includes(file) ? 'globalSetup' : 'setupFiles',
              dependency,
            });
        }
      }
      const globals = Object.keys(inputs.files).filter(
        (f) =>
          (vite
            ? !runnerConfig && isRunnerConfig(f)
            : scope?.isolated
              ? scope.roots.has(f) && scope.ownership(f).scope === 'suite'
              : globalInput.test(f) || (!command && !traversed.has(f))) &&
          source.test(f) &&
          !tests.has(f) &&
          !/(test|spec)\.[cm]?[jt]sx?$/.test(f),
      );
      const unresolved = new Set([...before.unknown, ...inputs.unknown]);
      // A handler that actually ran loaded its static imports in the
      // verified service image. Only handler edits may use this evidence.
      // Local edges and shared reads still take precedence.
      const served = new Set(state.served);
      const pendingHandlers = new Set<string>();
      if (policy.coverage && state.serviceRevision && [...dirty].every((f) => served.has(f))) {
        for (const file of served) {
          const kind = handlerImports(state, inputs, file);
          if (kind === 'static') unresolved.delete(file);
          if (kind === 'pending') pendingHandlers.add(file);
        }
      }
      if (scope?.isolated && !vite) {
        // The actual Jest resolver already attested these imports, including
        // mapper order. Never extend that proof to an unobserved request.
        for (const file of scope.roots) if (!scope.gaps.has(file)) unresolved.delete(file);
      }
      // Testfold loads its own config outside Vite. A helper can feed a hook
      // and also be imported by a single test. The hook affects the suite.
      if (runnerConfig) {
        if (!Object.hasOwn(inputs.files, runnerConfig))
          return full('Unindexed Testfold configuration');
        const shared = closure(runnerConfig);
        const dependency = [...shared].find((file) => unresolved.has(file));
        if (dependency)
          return full('Unresolved shared configuration', { file: runnerConfig, dependency });
        const changed = [...dirty].find((file) => shared.has(file));
        if (changed)
          return full('Global dependency changed', { file: runnerConfig, dependency: changed });
      }
      if (common) return full('Shared Testfold read', { file: common });
      if (vite) {
        // A static Vite transform cannot prove what import(expression) or a
        // native require loaded. Do not discharge those with an alias match.
        const opaque = new Set([
          ...(before.opaque ?? []),
          ...(inputs.opaque ?? []),
          ...(before.nativeRequests ?? []),
          ...(inputs.nativeRequests ?? []),
        ]);
        for (const file of unresolved) {
          if (
            file.startsWith('settings:') ||
            file === 'shared-config' ||
            (!opaque.has(file) && Object.hasOwn(vite.edges, file))
          )
            unresolved.delete(file);
        }
        for (const file of vite.setup) {
          const dependency = [...closure(file)].find((dep) => unresolved.has(dep));
          if (dependency) return full('Unresolved Vitest setup', { file, dependency });
        }
      }
      if (declared) {
        const dep = [...declared].find((f) => unresolved.has(f));
        if (dep) return full('Unresolved suite input', { file: dep });
      }
      const setting = [...unresolved].find((x) => {
        if (!x.startsWith('settings:')) return false;
        const path = x.slice('settings:'.length);
        // Data in tests can have fields such as paths or alias. Only a
        // configuration or a module it loads can set framework options.
        return (
          protectedInput.test(path) ||
          scope?.ownership(path).scope === 'suite' ||
          globals.some((root) => protectedInput.test(root) && closure(root).has(path))
        );
      });
      if (
        setting &&
        !command &&
        (!scope?.isolated ||
          dirty.has(setting.slice('settings:'.length)) ||
          !scope.localGaps ||
          [...dirty].some((f) => closure(setting.slice('settings:'.length)).has(f)))
      ) {
        const file = setting.slice('settings:'.length);
        return full('Shared framework settings', {
          file,
          setting: inputs.settings?.[file] ?? before.settings?.[file],
        });
      }
      // Preserve the configuration diagnostic when Jest also reports the resolved setup.
      for (const file of state.jestSetup ?? []) {
        const dependency = [...dirty].find((f) => closure(file).has(f));
        if (dependency) return full('Jest setup dependency changed', { file, dependency });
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
      if (scope?.localGaps)
        for (const test of state.tests) {
          if (scope.gapOwners.has(test.file)) {
            rediscover.add(test.file);
            chosen.add(test.id);
          }
        }
      for (const [i, groups] of roots.entries()) {
        for (const group of groups) {
          // A deferred import can still depend on the edit. Rerun every
          // observed caller of that handler, never an unrelated client.
          if (
            pendingHandlers.size &&
            [...pendingHandlers].some(
              (f) => group.has(f) && state.hits[state.tests[i]!.id]?.includes(f),
            )
          )
            chosen.add(state.tests[i]!.id);
          const file = state.tests[i]!.file;
          const dependency = [...unresolved].find(
            (f) =>
              group.has(f) &&
              // A sibling's missing lookup does not invalidate this owner's proof.
              (!scope?.localGaps || scope.unconfirmed.get(f)?.includes(file) !== false) &&
              !(pendingHandlers.has(f) && state.hits[state.tests[i]!.id]?.includes(f)),
          );
          if (!dependency) continue;
          if (!scope?.localGaps || scope.ownership(dependency).scope !== 'files')
            return full('Unresolved dependency', { file, dependency });
          cause ??= { file, dependency };
          chosen.add(state.tests[i]!.id);
          rediscover.add(file);
        }
      }
      for (const file of dirty) {
        // Only existing unrelated files can be excluded. Preserve known
        // readers, even if another declaration calls their input independent.
        const independent =
          !protectedInput.test(file) &&
          !tests.has(file) &&
          !policy.rules?.some((rule) => ruleMatches(file, rule.input)) &&
          policy.independent?.some((pattern) => declaredMatch(file, pattern));
        if (
          !Object.hasOwn(before.files, file) ||
          !Object.hasOwn(inputs.files, file) ||
          ((globalInput.test(file) || tests.has(file)) &&
            !((vite || scope?.isolated) && tests.has(file)) &&
            !independent)
        )
          return full('Inventory or global input: ' + file, { file });
        const readers = Object.hasOwn(state.reads, file) ? state.reads[file]! : [];
        const runtime = new Set<number>();
        for (const owner of readers) {
          const consumers = roots.flatMap((groups, i) =>
            groups.some((set) => set.has(owner)) ? [i] : [],
          );
          if (!consumers.length && owner && scope?.isolated) {
            // A child can load a helper without a static import from a test.
            // Follow its verified launch and filesystem readers as well.
            const ancestry = scope.ownership(owner);
            if (ancestry.scope === 'files') {
              const files = new Set(ancestry.owners);
              state.tests.forEach((test, i) => {
                if (files.has(test.file)) consumers.push(i);
              });
            }
          }
          if (!consumers.length) return full('Shared filesystem read: ' + file, { file });
          for (const i of consumers) runtime.add(i);
        }
        const matched = state.tests.filter(
          (t, i) =>
            runtime.has(i) ||
            roots[i]!.some((s) => s.has(file)) ||
            policy.rules?.some(
              (rule) => ruleMatches(file, rule.input) && ruleMatches(t.file, rule.tests),
            ),
        );
        if (
          !matched.length &&
          scope?.isolated &&
          scope.localGaps &&
          !scope.roots.has(file) &&
          (!source.test(file) ||
            (!vite &&
              ![before, inputs].some((graph) =>
                Object.values(graph.typeOnly ?? {}).some((deps) => deps.includes(file)),
              ))) &&
          !globalInput.test(file) &&
          !policy.inputs?.length &&
          !policy.independent?.length &&
          // The refinement pass already includes all confirmed child owners.
          // The primary pass must still treat their hidden inputs as unknown.
          (!state.children || current === state) &&
          !inputs.sharedChild &&
          !before.sharedChild &&
          !independent
        ) {
          reasons.push('No project reader: ' + file);
          continue;
        }
        if (!matched.length && independent) {
          reasons.push('Independent input: ' + file);
          continue;
        }
        if (!matched.length || matched.some((t) => t.status === 'skipped'))
          return full('Unknown impact: ' + file, { file });
        if (command) return full('Command dependency changed', { file });
        for (const t of matched) {
          chosen.add(t.id);
          if (
            (readers.length > 0 && runtime.has(state.tests.indexOf(t))) ||
            closure(t.file).has(file) ||
            policy.rules?.some(
              (rule) => ruleMatches(file, rule.input) && ruleMatches(t.file, rule.tests),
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
    cause,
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

// Only a certified loader site can be discharged. Keep every other dynamic
// read in that file, including reads from newly reached code.
export function dynamicSites(
  inputs: Inputs,
  file: string,
  scope: ReturnType<typeof environmentScope>,
) {
  const sites = inputs.dynamicSites?.[file]?.filter(
    (site) => scope?.untracked(file, site.kind)?.length !== 0,
  );
  const pending = inputs.requests?.[file]?.filter(
    (r) => r.kind === fixedLoader && !scope?.verified.has(r),
  );
  return pending?.length ? [...(sites ?? []), ...pending] : sites;
}

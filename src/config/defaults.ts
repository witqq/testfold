import { matchesFileFilter, matchesVitestFile } from '../utils/file-filters.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config, Suite } from './types.js';

// Keep existing projects on their original config. Node's default test-*
// pattern also matches the legacy name, so recommend testfold.config.ts.
export const configFiles = ['test-runner', 'testfold'].map((name) =>
  ['ts', 'js', 'mjs', 'cjs', 'mts', 'cts'].map((ext) => `${name}.config.${ext}`),
);
const runnerConfigs = new Set(configFiles.flat());
export const isRunnerConfig = (path: string) => runnerConfigs.has(path);

const packages = {
  jest: 'jest',
  vitest: 'vitest',
  playwright: '@playwright/test',
  node: undefined,
};
type Builtin = keyof typeof packages;
type Preset = Omit<Suite, 'command' | 'resultFile' | 'type' | 'name'> & {
  type: Builtin;
  name?: string;
  configFile?: string;
  command?: never;
  resultFile?: never;
};
export type ProjectConfig = Omit<Config, 'suites' | 'artifactsDir'> & {
  artifactsDir?: string;
  suites: (Suite | Preset | Builtin)[];
};

export const nodeTestCommand =
  'node --test --test-reporter=testfold/node --test-reporter-destination="$TESTFOLD_RESULT_FILE"';

function command(type: Builtin, config?: string, serial = false) {
  if (config && (!/^[\w./-]+$/.test(config) || config.startsWith('-') || type === 'node'))
    throw Error('Use a simple framework configFile path or specify the full command');
  const options = config ? ' --config ' + config : '';
  switch (type) {
    case 'jest':
      return (
        'jest' +
        options +
        (serial ? ' --runInBand' : '') +
        ' --json --outputFile "$TESTFOLD_RESULT_FILE"'
      );
    case 'vitest':
      return (
        'vitest run' +
        options +
        ' --reporter=testfold/vitest --reporter=json --outputFile="$TESTFOLD_RESULT_FILE"'
      );
    case 'playwright':
      return (
        'playwright test' +
        options +
        ' --reporter=json --output="$TESTFOLD_ARTIFACTS_DIR/playwright" > "$TESTFOLD_RESULT_FILE"'
      );
    case 'node':
      return nodeTestCommand;
  }
}

export function defineConfig(config: ProjectConfig): Config {
  return {
    artifactsDir: './test-results',
    ...config,
    suites: config.suites.map((input) => {
      const suite = typeof input === 'string' ? { type: input } : input;
      if (suite.command !== undefined || suite.resultFile !== undefined) {
        if ('configFile' in suite)
          throw Error(
            'Use configFile with a built-in preset or put the config path in the explicit command',
          );
        return suite as Suite;
      }
      const { type, name = type, configFile, ...options } = suite;
      if (!Object.hasOwn(packages, type)) throw Error('Custom suites require a command and parser');
      return {
        ...options,
        name,
        type,
        incremental:
          options.incremental === false ? false : { environment: 'auto', ...options.incremental },
        command: command(type, configFile),
        resultFile: 'results.json',
      };
    }),
  };
}

// Never execute arbitrary package scripts, silently drop wrappers or guess which
// of several frameworks owns the project's test inventory.
export function discover(manifest: string): Config {
  const {
    scripts = {},
    dependencies,
    devDependencies,
  } = JSON.parse(readFileSync(manifest, 'utf8'));
  const deps = { ...dependencies, ...devDependencies };
  const script = scripts.test?.trim();
  const message =
    'Cannot infer one test command. Keep your existing checks and define suites in testfold.config.ts. See testfold --help.';
  if (scripts.pretest || scripts.posttest) throw Error(message);
  const match =
    /^(jest(?: --runInBand)?|vitest(?: run)?|playwright test|node --test)(?: --config[ =]([\w./-]+))?$/.exec(
      script,
    );
  let type: Builtin;
  if (match) type = match[1]!.split(' ')[0] as Builtin;
  else {
    if (script && script !== 'testfold' && script !== 'echo "Error: no test specified" && exit 1')
      throw Error(message);
    const found = (Object.keys(packages) as Builtin[]).filter(
      (key) => packages[key] && deps[packages[key]!],
    );
    if (found.length !== 1) throw Error(message);
    type = found[0]!;
  }
  const pkg = packages[type];
  if (pkg && (!deps[pkg] || !existsSync(join(dirname(manifest), 'node_modules', '.bin', type))))
    throw Error('Install ' + pkg + ' locally or configure an explicit suite. See testfold --help.');
  return defineConfig({
    suites: [
      {
        type,
        name: type,
        incremental: { environment: 'auto' },
        command: command(type, match?.[2], !!match?.[1]?.includes('--runInBand')),
        resultFile: 'results.json',
      },
    ],
  });
}

export function selectSuites(
  config: Config,
  names: string[] = [],
  filters: string[] = [],
  cwd = process.cwd(),
) {
  const wanted = new Set<string>();
  for (const name of names) {
    const members = config.groups?.[name];
    if (Array.isArray(members)) for (const member of members) wanted.add(member.toLowerCase());
    else wanted.add(name.toLowerCase());
  }
  const suites = names.length
    ? config.suites.filter((suite) => wanted.has(suite.name.toLowerCase()))
    : config.suites;
  for (const suite of suites) wanted.delete(suite.name.toLowerCase());
  if (wanted.size)
    throw Error(
      'Unknown suite or group: ' +
        [...wanted].join(', ') +
        '. Available: ' +
        [...config.suites.map((s) => s.name), ...Object.keys(config.groups ?? {})].join(', '),
    );
  if (!filters.length) return suites;
  const selected = suites.flatMap((s) => {
    if (!s.files) return [s];
    const files = s.files.filter((file) =>
      filters.some((filter) =>
        s.type === 'vitest'
          ? matchesVitestFile(filter, file, cwd, cwd)
          : matchesFileFilter(filter, file, cwd),
      ),
    );
    return files.length ? [{ ...s, files }] : [];
  });
  if (!selected.length) throw Error('No declared test files match --file: ' + filters.join(', '));
  return selected;
}

export function suitePaths(s: Suite, filters?: string | string[], cwd = process.cwd()) {
  if (!s.files) return [];
  if (s.type === 'jest') return ['--runTestsByPath', ...s.files];
  if (s.type === 'vitest' && filters) {
    const values = [filters].flat();
    return s.files.flatMap((file) => {
      const hits = values.filter((value) => matchesVitestFile(value, file, cwd, cwd));
      if (!hits.length || hits.some((value) => !/:\d+$/.test(value))) return [file];
      return hits.map((value) => file + value.slice(value.lastIndexOf(':')));
    });
  }
  return s.files;
}

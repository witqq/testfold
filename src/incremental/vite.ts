import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Reporter, TestModule, Vitest } from 'vitest/node';
import type { Index } from './inputs.js';

export interface ViteGraph {
  isolated?: boolean;
  config: string[];
  setup: string[];
  globalSetup: string[];
  edges: Record<string, string[]>;
}

// A second reporter observes the Vite instance that actually ran the suite.
// Loading a config again during --plan could execute setup or generate files.
const calls = fileURLToPath(new URL('../instrumentation/vitest-calls.js', import.meta.url));
export default class Dependencies implements Reporter {
  onInit(ctx: Vitest) {
    if (!process.env.TESTFOLD_READ_EVENTS || ctx.projects.length !== 1) return;
    const project = ctx.projects[0]!;
    if (
      project.browser ||
      !project.config.isolate ||
      project.config.coverage?.enabled ||
      project.config.sequence.hooks !== 'stack'
    )
      return;
    try {
      // A standalone reporter may be installed without the worker hooks.
      // createRequire accepts a base path even when that file is missing.
      createRequire(import.meta.url).resolve(calls);
      // A different Vitest instance cannot supply the active hook registry.
      if (
        createRequire(calls).resolve('vitest') !==
        createRequire(resolve(project.config.root, 'package.json')).resolve('vitest')
      )
        return;
      project.config.setupFiles.push(calls);
    } catch {
      /* no compatible setup module */
    }
  }
  onTestRunEnd(modules: ReadonlyArray<TestModule>) {
    const output = process.env.TESTFOLD_VITE_GRAPH;
    const root = process.env.TESTFOLD_READ_ROOT;
    if (!output || !root) return;
    try {
      const project = modules[0]?.project;
      if (
        !project ||
        project.vitest.projects.length !== 1 ||
        modules.some((m) => m.project !== project) ||
        project.browser
      )
        return;
      const local = (file: string) => {
        if (!isAbsolute(file)) throw Error('Unresolved Vite input');
        const key = relative(root, file).replaceAll('\\', '/');
        if (key.startsWith('../') || isAbsolute(key)) throw Error('External Vite input');
        return key;
      };
      const { config, environments } = project.vite;
      const inputs = new Set(config.configFileDependencies.map(local));
      if (config.configFile) inputs.add(local(config.configFile));
      const globalSetup = [project.config.globalSetup].flat().map(local);
      const configured = project.config.setupFiles.filter((f) => f !== calls);
      const setup = [...configured.map(local), ...globalSetup];
      const files = modules.map((m) => local(m.moduleId));
      const edges: ViteGraph['edges'] = Object.create(null);
      // Restrict traversal to links from the reported tests and shared setup.
      // Other environments also contain the reporters and Vitest's own tools.
      for (const environment of Object.values(environments)) {
        const queue = new Set(
          [
            ...modules.map((m) => m.moduleId),
            ...configured,
            ...[project.config.globalSetup].flat(),
          ].flatMap((id) => {
            const node = environment.moduleGraph.getModuleById(id);
            return node ? [node] : [];
          }),
        );
        for (const node of queue) {
          if (!node.file || !node.transformResult) return;
          const file = local(node.file);
          const deps = (edges[file] ??= []);
          for (const child of node.importedModules) {
            if (!child.file) return;
            if (child.file.includes('/node_modules/')) continue;
            deps.push(local(child.file));
            if (child.transformResult) queue.add(child);
          }
        }
      }
      if (![...files, ...setup].every((f) => Object.hasOwn(edges, f))) return;
      writeFileSync(
        output,
        JSON.stringify({
          isolated: project.config.isolate === true,
          files,
          config: [...inputs],
          setup,
          globalSetup,
          edges,
        }),
        {
          flag: 'wx',
          mode: 0o600,
        },
      );
    } catch {
      // Missing evidence must widen selection, never change Vitest's own result.
    }
  }
}

export function graphOptions(explicitJson: boolean) {
  return explicitJson ? ['--reporter=' + fileURLToPath(import.meta.url)] : [];
}

export function transformOptions(cwd: string) {
  const options: string[] = [];
  // Vitest 5 can reuse a transform with old alias targets after an extended
  // tsconfig changes. A fresh graph needs fresh resolution on every worker.
  try {
    const pkg = createRequire(resolve(cwd, 'package.json'))('vitest/package.json');
    if (pkg.version.startsWith('5.')) options.push('--no-fsModuleCache');
  } catch {
    // A globally installed CLI may not expose its package to the project.
  }
  return options;
}

export function incorporateGraph(path: string, state: Index, checks: { file: string }[]) {
  try {
    const data: ViteGraph & { files: string[] } = JSON.parse(readFileSync(path, 'utf8'));
    const files = new Set(checks.map((t) => t.file));
    const known = (f: string) => typeof f === 'string' && Object.hasOwn(state.inputs.files, f);
    if (
      !files.size ||
      files.size !== data.files.length ||
      ![...files].every((f) => data.files.includes(f) && Object.hasOwn(data.edges, f)) ||
      ![...data.config, ...data.setup].every(known) ||
      !data.globalSetup.every((f) => data.setup.includes(f)) ||
      !data.setup.every((f) => Object.hasOwn(data.edges, f))
    )
      throw Error('Incomplete Vitest inputs');
    const graph = (state.vitest ??= {
      isolated: true,
      config: [],
      setup: [],
      globalSetup: [],
      edges: Object.create(null),
    });
    graph.isolated = !!graph.isolated && data.isolated === true;
    graph.config = [...new Set([...graph.config, ...data.config])];
    graph.globalSetup = [...new Set([...graph.globalSetup, ...data.globalSetup])];
    graph.setup = [...new Set([...graph.setup, ...data.setup])];
    for (const [file, deps] of Object.entries(data.edges)) {
      if (!known(file) || !Array.isArray(deps) || !deps.every(known))
        throw Error('Unknown Vite module');
      graph.edges[file] = [...new Set([...(graph.edges[file] ?? []), ...deps])];
    }
  } catch {
    state.incomplete = true;
    state.missingViteGraph = true;
    delete state.vitest;
  }
}

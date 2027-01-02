import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { keyDigest } from '../instrumentation/case-inputs.js';
import type { Check } from './engine.js';
import type { Index } from './inputs.js';
import type { Suite } from '../config/types.js';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const observedInputs = z.object({ keys: z.array(digest), files: z.array(z.string()) });
const observation = z.object({
  valid: z.boolean(),
  separator: z.enum([' ', ' > ']),
  shared: observedInputs,
  cases: z.array(z.tuple([digest, observedInputs])),
});
const records = z.array(
  z
    .tuple([
      z.enum([
        'file',
        'directory',
        'copy',
        'unknown',
        'child',
        'inputs',
        'jest-module',
        'resolution',
        'setup',
      ]),
      z.string(),
    ])
    .rest(z.string()),
);

// Resolve a copied tree against the same inventory used for change detection.
// Never traverse a live tree after the test or the server has shut down.
export function readInputs(file: string, files: Index['inputs']['files']) {
  if (!file.endsWith('/')) return [file];
  const prefix = file === './' ? '' : file;
  return Object.keys(files).filter((f) => f.startsWith(prefix) && !f.endsWith('/'));
}

export function observeCommand(command: Suite, dir: string, root: string, ignore: string) {
  const events = join(dir, 'read-events');
  mkdirSync(events, { mode: 0o700 });
  return {
    ...command,
    env: {
      ...command.env,
      TESTFOLD_READ_EVENTS: events,
      TESTFOLD_READ_IGNORE: ignore,
      TESTFOLD_READ_ROOT: root,
    },
  };
}

export function incorporateReads(dir: string, state: Index, checks: Check[]) {
  const current: NonNullable<Index['caseReads']> = Object.create(null);
  const seen = new Set<string>();
  for (const check of checks)
    if (check.status !== 'skipped' && state.caseReads) delete state.caseReads[check.file];
  try {
    const tests = new Set(checks.map((t) => t.file));
    const files = readdirSync(dir);
    const markers = files.filter((file) => file.endsWith('.jsonl'));
    const ledger = new Map<string, string[]>();
    for (const entry of readFileSync(join(dir, 'workers'), 'utf8').trim().split('\n')) {
      const [id, digest, ...extra] = entry.split(' ');
      if (!id || extra.length) throw Error('Invalid worker entry');
      if (digest === undefined && !ledger.has(id)) ledger.set(id, []);
      else if (digest && ledger.has(id)) ledger.get(id)!.push(digest);
      else throw Error('Unregistered or duplicate worker');
    }
    const workers = [...ledger.keys()];
    if (
      !markers.length ||
      markers.length + 1 !== files.length ||
      markers.length !== workers.length ||
      workers.some((id) => !markers.includes(id + '.jsonl'))
    )
      throw Error('Missing filesystem observations');
    const observed = new Map<string, Set<string>>();
    for (const marker of markers) {
      const input = readFileSync(join(dir, marker), 'utf8');
      const lines = input.split('\n');
      const expected = ledger.get(marker.slice(0, -6))!;
      if (
        lines.pop() !== '' ||
        lines.length !== expected.length ||
        lines.some((line, i) => createHash('sha256').update(line).digest('hex') !== expected[i])
      )
        throw Error('Incomplete read journal');
      const importers = new Map<string, Set<string>>();
      const modules = new Set<string>();
      for (const [kind, file, ...frames] of records.parse(lines.map((line) => JSON.parse(line)))) {
        if (kind === 'inputs') {
          const data = observation.parse(JSON.parse(frames[0]!));
          const group = checks.filter((t) => t.file === file && t.status !== 'skipped');
          // Names in the runner hook are flattened. Ambiguous or repeated
          // names cannot be mapped back to a unique report identity.
          const ids = new Map(group.map((t) => [keyDigest(t.titles.join(data.separator)), t.id]));
          const tests: Record<string, typeof data.shared> = Object.create(null);
          if (
            !seen.has(file) &&
            data.valid &&
            group.length &&
            group.length === ids.size &&
            data.cases.length === group.length &&
            group.every((t) => t.attempts.length === 1)
          ) {
            for (const [name, reads] of data.cases) {
              const id = ids.get(name);
              if (id) tests[id] = reads;
            }
            if (Object.keys(tests).length === group.length)
              current[file] = { tests, shared: data.shared };
          } else delete current[file];
          seen.add(file);
          continue;
        }
        if (kind === 'setup') {
          if (Object.hasOwn(state.inputs.files, file)) {
            const paths = (state.jestSetup ??= []);
            if (!paths.includes(file)) paths.push(file);
          }
          continue;
        }
        if (kind === 'resolution') {
          const [request, target] = frames;
          if (!request || !target || !/^[a-f0-9]{64}$/.test(request) || frames.length !== 2)
            throw Error('Invalid resolution event');
          if (
            !Object.hasOwn(state.inputs.files, file) ||
            !Object.hasOwn(state.inputs.files, target)
          )
            continue;
          const graph: NonNullable<Index['resolutions']> = (state.resolutions ??=
            Object.create(null));
          const edges = Object.hasOwn(graph, file)
            ? graph[file]!
            : (graph[file] = Object.create(null));
          const paths = (edges[request] ??= []);
          if (!paths.includes(target)) paths.push(target);
          const parents = importers.get(target) ?? new Set<string>();
          parents.add(file);
          importers.set(target, parents);
          continue;
        }
        if (kind === 'child') {
          const source = frames.find((f) => Object.hasOwn(state.inputs.files, f)) ?? '*';
          const owners = frames.filter((f) => tests.has(f));
          const children: Record<string, string[]> = (state.children ??= Object.create(null));
          const prior = Object.hasOwn(children, source) ? children[source]! : [];
          children[source] = [...new Set([...prior, ...(owners.length ? owners : [''])])];
          continue;
        }
        // A runner opening the test it is about to execute is inventory
        // evidence. Keep other modules and application reads of the same path.
        if (kind === 'jest-module' && tests.has(file) && !frames.length) continue;
        if (kind === 'unknown') {
          const location = frames.find((frame) => Object.hasOwn(state.inputs.files, frame));
          state.unresolvedRead ??= location;
          const unresolved = (state.unresolvedReads ??= []);
          if (!unresolved.includes(location ?? '*')) unresolved.push(location ?? '*');
          state.incomplete = true;
          continue;
        }
        if (!file) continue;
        const keys = kind === 'directory' ? [file + '/'] : readInputs(file, state.inputs.files);
        // A helper can be imported by one test and invoked by another
        // through a worker. Static importers alone cannot prove attribution.
        const callers = frames.filter((frame) => tests.has(frame));
        for (const key of keys) {
          // New or removed paths already force a complete inventory scan.
          if (!Object.hasOwn(state.inputs.files, key) && key !== './') continue;
          const readers = observed.get(key) ?? new Set<string>();
          if (kind === 'jest-module' && !callers.length) {
            // A later import must never reclassify an earlier unowned read.
            if (!importers.has(key)) readers.add('');
            modules.add(key);
          } else if (!callers.length) readers.add('');
          else {
            readers.add(frames[0]!);
            for (const test of callers) readers.add(test);
          }
          observed.set(key, readers);
        }
      }
      // An async ESM transform can run after the test frame has unwound.
      // Only link module loads to resolutions from this same worker. Keep
      // unowned application reads, even if they refer to the same file.
      for (const file of modules) {
        const readers = observed.get(file)!;
        for (const parent of importers.get(file) ?? ['']) readers.add(parent);
      }
    }
    if (Object.keys(current).length)
      state.caseReads = Object.assign(Object.create(null), state.caseReads, current);
    // Store separate edges. Static graph entries may be reused on later scans.
    for (const [file, owners] of observed) {
      const prior = Object.hasOwn(state.reads, file) ? state.reads[file]! : [];
      state.reads[file] = [...new Set([...prior, ...owners])];
    }
  } catch {
    state.incompleteJournal = true;
    state.incomplete = true;
  }
}

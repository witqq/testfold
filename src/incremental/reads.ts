import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { keyDigest, observationGaps } from '../instrumentation/case-inputs.js';
import type { Check } from './engine.js';
import type { Index } from './inputs.js';
import type { Suite } from '../config/types.js';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const observedInputs = z.object({ keys: z.array(digest), files: z.array(z.string()) });
const observation = z.object({
  valid: z.boolean(),
  gaps: z.array(z.enum(observationGaps)).optional(),
  separator: z.enum([' ', ' > ']),
  shared: observedInputs,
  deferred: z.array(z.tuple([z.string(), digest, z.string()])).optional(),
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
        'process',
        'watch',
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
    if (check.status !== 'skipped') {
      delete state.caseReads?.[check.file];
      delete state.observationGaps?.[check.file];
    }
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
    // Validate all journals before resolving a child. A worker can finish
    // before its spawning process records the returned PID.
    const launches = new Map<string, Set<string>>();
    const journals = markers.map((marker) => {
      const input = readFileSync(join(dir, marker), 'utf8');
      const lines = input.split('\n');
      const expected = ledger.get(marker.slice(0, -6))!;
      if (
        lines.pop() !== '' ||
        lines.length !== expected.length ||
        lines.some((line, i) => createHash('sha256').update(line).digest('hex') !== expected[i])
      )
        throw Error('Incomplete read journal');
      const events = records.parse(lines.map((line) => JSON.parse(line)));
      const identity = events.find((e) => e[0] === 'process');
      const pid = identity?.[1],
        parent = identity?.[2];
      if (pid)
        for (const [kind, child, ...frames] of events) {
          if (kind !== 'child' || !child) continue;
          const id = pid + '/' + child;
          const owners = launches.get(id) ?? new Set<string>();
          const files = frames.filter((frame) => tests.has(frame));
          for (const file of files.length ? files : ['']) owners.add(file);
          launches.set(id, owners);
        }
      return { events, pid, parent, launcher: identity?.[3], tag: identity?.[4] };
    });
    // Both ends must agree at every hop. A missing or ambiguous parent
    // leaves the event shared, even if another reader has a known owner.
    const parents = new Map<string, string | undefined>();
    for (const { pid, parent, launcher, tag } of journals) {
      if (!pid) continue;
      let from = parent;
      if (tag && launcher) {
        const link = launches.get(launcher + '/' + tag);
        if (!link || launches.has(launcher + '/' + pid))
          throw Error('Ambiguous synchronous launch');
        launches.set(launcher + '/' + pid, link);
        from = launcher;
      }
      parents.set(pid, parents.has(pid) && parents.get(pid) !== from ? undefined : from);
    }
    function inheritedOwners(pid?: string) {
      const seen = new Set<string>();
      while (pid && !seen.has(pid)) {
        seen.add(pid);
        const parent = parents.get(pid);
        if (!parent) break;
        const links = launches.get(parent + '/' + pid);
        if (!links) break;
        if (!links.has('')) return [...links];
        if (links.size > 1) break;
        pid = parent;
      }
      return [];
    }
    for (const { events, pid } of journals) {
      const inherited = inheritedOwners(pid);
      const importers = new Map<string, Set<string>>();
      const modules = new Set<string>();
      for (const [kind, file, ...frames] of events) {
        if (kind === 'process') continue;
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
              current[file] = { tests, shared: data.shared, deferred: data.deferred };
          } else delete current[file];
          if (!current[file] && group.length) {
            const gaps = (state.observationGaps ??= Object.create(null));
            gaps[file] = data.gaps?.length ? data.gaps : ['Incomplete test inventory'];
          }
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
        if (kind === 'watch' || kind === 'child') {
          const source = frames.find((f) => Object.hasOwn(state.inputs.files, f)) ?? '*';
          const direct = frames.filter((f) => tests.has(f));
          const owners = direct.length ? direct : inherited;
          if (kind === 'watch') {
            const watches: Record<string, string[]> = (state.watches ??= Object.create(null));
            const previous = Object.hasOwn(watches, source) ? watches[source] : undefined;
            watches[source] =
              !owners.length || owners.includes('') || previous?.length === 0
                ? []
                : [...new Set([...(previous ?? []), ...owners])];
            continue;
          }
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
        const direct = frames.filter((frame) => tests.has(frame));
        const callers = direct.length ? direct : inherited;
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
            // Virtual frames such as inline scripts are not project files.
            // The confirmed test caller still owns the actual file read.
            const source = frames.find((frame) => Object.hasOwn(state.inputs.files, frame));
            if (source) readers.add(source);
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

import type { SelectionCause, SelectionWarning } from '../config/types.js';
import type { Policy } from './engine.js';
import {
  choose,
  handlerImports,
  dynamicSites,
  type environmentScope,
  withGroups,
  type Index,
  type Inputs,
  type Plan,
} from './inputs.js';

type Scope = ReturnType<typeof environmentScope>;
// Plans describe the previous inventory. Do not carry an observation over
// to a removed or rewritten test file, or present missing evidence as {}.
export function reportedGaps(state?: Index, inputs = state?.inputs) {
  if (!state?.tests.length || !inputs || state.incompleteJournal) return;
  const gaps: NonNullable<Index['observationGaps']> = Object.create(null);
  let complete = true;
  for (const { file, id } of state.tests) {
    if (!Object.hasOwn(inputs.files, file) || inputs.files[file] !== state.inputs.files[file]) {
      complete = false;
      continue;
    }
    const reasons = state.observationGaps?.[file];
    if (reasons?.length && !gaps[file]) gaps[file] = [...new Set(reasons)];
    if (!state.caseReads?.[file]?.tests[id]) complete = false;
  }
  return complete || Object.keys(gaps).length ? gaps : undefined;
}

type Evidence = {
  scope: Scope;
  state?: Index;
  inputs: Inputs;
  changed: string[];
  required: Set<string>;
  automatic: boolean;
  policy: Policy;
  runnerConfig?: string;
};

// Keep the existing primary reason. Explain all the supporting evidence in
// one pass, including inputs which could not be attributed to a test.
export function refineSelection(plan: Plan, evidence: Evidence) {
  const { scope, state, inputs, changed, required, automatic, policy, runnerConfig } = evidence;
  const causes: SelectionCause[] = [];
  const seen = new Set<string>();
  const files = new Set<string>(scope?.localGaps ? scope.gapOwners : []);
  let local =
    automatic &&
    !!scope?.isolated &&
    (!scope.uncertain || scope.localGaps) &&
    policy.unit !== 'command' &&
    !policy.external &&
    !state?.incomplete &&
    !state?.missingViteGraph;
  const ownership = new Map<string, ReturnType<NonNullable<Scope>['ownership']>>();
  const coverageOwners = new Map<string, Set<string>>();
  if (!scope && policy.coverage && state && !state.incomplete) {
    for (const test of state.tests)
      for (const file of state.hits[test.id] ?? []) {
        if (!coverageOwners.has(file)) coverageOwners.set(file, new Set());
        coverageOwners.get(file)!.add(test.file);
      }
  }
  function owners(file: string) {
    if (!scope) {
      const files = coverageOwners.get(file);
      if (files)
        return {
          scope:
            inputs.shared?.includes(file) ||
            state?.inputs.shared?.includes(file) ||
            state?.reads[file]?.includes('')
              ? ('suite' as const)
              : ('files' as const),
          owners: [...files],
        };
      return { scope: 'unknown' as const, owners: [] };
    }
    if (!ownership.has(file)) ownership.set(file, scope.ownership(file));
    return ownership.get(file)!;
  }
  // If the graph itself is unavailable, keep the inventory and read
  // journal visible. Other project-wide candidates are not observed edges.
  const known =
    !scope && state
      ? new Set([
          ...state.tests.map((t) => t.file),
          ...Object.keys(state.reads),
          ...(state.jestSetup ?? []),
          ...(state.vitest?.setup ?? []),
          ...(state.vitest?.config ?? []),
          ...(inputs.shared ?? []),
          runnerConfig,
        ])
      : undefined;
  function add(c: SelectionCause, affectsEnvironment = false) {
    if (
      affectsEnvironment &&
      !(scope?.localGaps && c.file && !scope.roots.has(c.file) && c.source === 'environment')
    ) {
      if (c.scope !== 'files' || !c.owners?.length) local = false;
      else for (const file of c.owners) files.add(file);
    }
    if (
      c.file &&
      (c.source === 'environment' || c.source === 'import') &&
      (scope
        ? !scope.roots.has(c.file) && c.scope === 'unknown'
        : known && !known.has(c.file) && c.scope === 'unknown')
    )
      c.potential = true;
    const key = JSON.stringify(c);
    if (!seen.has(key)) {
      seen.add(key);
      causes.push(c);
    }
  }
  const dirty = new Set(inputs.base);
  if (state) {
    for (const file of Object.keys(inputs.files))
      if (inputs.files[file] !== state.inputs.files[file]) dirty.add(file);
    for (const file of Object.keys(state.inputs.files))
      if (!Object.hasOwn(inputs.files, file)) dirty.add(file);
  }
  for (const file of dirty) {
    const readers = state?.reads[file];
    add({
      file,
      source: readers?.length ? 'read' : 'input',
      reason: !Object.hasOwn(inputs.files, file)
        ? 'Input removed'
        : state && !Object.hasOwn(state.inputs.files, file)
          ? 'Input added'
          : 'Input changed',
      ...owners(file),
    });
  }
  for (const [graph, setting] of [
    [inputs, 'current snapshot'],
    [state?.inputs, 'previous snapshot'],
  ] as const) {
    for (const file of graph?.unsupportedEntries ?? [])
      add({
        file,
        setting,
        source: 'input',
        scope: 'unknown',
        reason: 'Unsupported filesystem entry',
      });
    if (dirty.size && graph && !state?.vitest && policy.unit !== 'command') {
      for (const [file, key] of Object.entries(graph.settings ?? {}))
        if (
          plan.cause?.file === file &&
          (plan.reason === 'Shared framework settings' ||
            plan.reason === 'Shared setup or custom resolution')
        )
          add({
            file,
            setting: key,
            source: 'import',
            scope: 'suite',
            reason: 'Shared framework settings',
          });
    }
  }
  if (state?.incompleteJournal)
    add({ source: 'history', scope: 'unknown', reason: 'Incomplete read journal' });
  if (state?.missingViteGraph)
    add({ source: 'history', scope: 'unknown', reason: 'Incomplete Vitest dependency graph' });
  for (const file of state?.unresolvedReads ?? [])
    add({ source: 'read', scope: 'unknown', reason: 'Unresolved filesystem read', file });
  if (
    state?.incomplete &&
    !state.incompleteJournal &&
    !state.missingViteGraph &&
    !state.unresolvedReads?.length
  )
    add({
      source: 'history',
      scope: 'unknown',
      reason: state.unresolvedRead ? 'Unresolved filesystem read' : 'Incomplete coverage',
      file: state.unresolvedRead,
    });
  if (inputs.sharedUnknown || state?.inputs.sharedUnknown)
    add({ source: 'read', scope: 'unknown', reason: 'Incomplete Testfold reads' });
  for (const file of scope?.gaps ?? []) {
    const missing = inputs.requests?.[file]?.filter(
      (request) =>
        request.kind !== 'Type-only import' &&
        (request.target
          ? !scope?.verified.has(request)
          : state?.resolutions?.[file]?.[request.id]?.length !== 1),
    );
    const native =
      inputs.dynamicSites?.[file]?.filter(
        (site) => site.kind === 'Native addon via createRequire',
      ) ?? [];
    const pending = [...(missing ?? []), ...native];
    for (const site of pending.length ? pending : [undefined])
      add({
        file,
        source: 'import',
        reason: 'Incomplete dependency graph',
        line: site?.line,
        setting: site?.kind,
        ...owners(file),
        ...(scope?.unconfirmed.has(file) ? { owners: scope.unconfirmed.get(file) } : {}),
      });
  }
  if (state && !scope && (dirty.size || automatic))
    for (const file of new Set([...inputs.unknown, ...state.inputs.unknown]))
      if (Object.hasOwn(inputs.files, file) || Object.hasOwn(state.inputs.files, file)) {
        const service = policy.coverage && handlerImports(state, inputs, file);
        if (service === 'static' && [...dirty].every((f) => state.served?.includes(f))) continue;
        const sites =
          service === 'pending'
            ? inputs.requests?.[file]?.filter((r) => !r.staticImport)
            : undefined;
        for (const site of sites?.length ? sites : [undefined])
          add({
            file,
            source: 'import',
            reason: 'Incomplete dependency graph',
            ...owners(file),
            ...(site ? { line: site.line, setting: site.kind, potential: true } : {}),
          });
      }
  if (inputs.sharedChild || state?.inputs.sharedChild)
    add(
      { file: runnerConfig, source: 'process', reason: 'Observed child process', scope: 'suite' },
      automatic,
    );
  for (const [file, readers] of Object.entries(state?.children ?? {})) {
    const known = readers.filter(Boolean);
    add(
      {
        file,
        source: 'process',
        reason: 'Observed child process',
        scope: readers.includes('') || !scope ? 'unknown' : 'files',
        owners: known,
      },
      automatic,
    );
  }
  for (const file of scope?.changedReaders ?? [])
    add(
      {
        file,
        reason: 'Observed environment changed',
        source: 'environment',
        scope: 'files',
        owners: [file],
      },
      true,
    );
  for (const [file, owners] of Object.entries(state?.watches ?? {})) {
    add(
      {
        source: 'read',
        file,
        owners,
        scope: owners.length && scope ? 'files' : 'unknown',
        reason: 'Active filesystem watcher',
      },
      true,
    );
  }
  const matched = new Set<string>();
  const keys = new Set(changed);
  if (automatic && state)
    for (const [file, reads] of Object.entries(inputs.envReads ?? {})) {
      const outside = scope && !scope.roots.has(file);
      if (outside && !scope.uncertain) continue;
      const sites = dynamicSites(inputs, file, scope);
      if (sites?.length ?? reads === null) {
        for (const site of sites?.length ? sites : [undefined]) {
          const pending = scope?.untracked(file, site?.kind);
          // A framework setup can rule out narrowing entirely. Explain the
          // worker records even when no subset of readers was certified.
          for (const owner of pending ?? owners(file).owners ?? [])
            for (const setting of state.observationGaps?.[owner] ?? [])
              add({
                file: owner,
                owners: [owner],
                source: 'history',
                scope: 'files',
                reason: 'Incomplete test observations',
                setting,
              });
          add(
            {
              file,
              reason: 'Dynamic environment access',
              source: 'environment',
              setting: site?.kind,
              line: site?.line || undefined,
              ...owners(file),
              ...(pending ? { owners: pending } : {}),
            },
            true,
          );
        }
      }
      for (const key of reads ?? [])
        if (keys.has(key)) {
          matched.add(key);
          add(
            {
              file,
              reason: 'Declared environment changed',
              source: 'environment',
              setting: key,
              ...owners(file),
            },
            true,
          );
        }
    }
  for (const key of changed)
    if (!matched.has(key) || required.has(key))
      add(
        {
          source: 'environment',
          scope: 'suite',
          reason: 'Declared environment changed',
          setting: key,
        },
        true,
      );
  if (state) {
    const pending = new Set(state.pending);
    for (const t of state.tests)
      if (t.status === 'failed' || pending.has(t.id))
        add({
          file: t.file,
          owners: [t.file],
          scope: 'files',
          source: 'history',
          reason: 'Failed or unfinished test',
        });
  }
  if (plan.cause && !causes.some((c) => c.reason === plan.reason && c.file === plan.cause?.file))
    add({
      ...plan.cause,
      source: 'selection',
      reason: plan.reason,
      scope: plan.selected ? 'files' : 'suite',
    });
  if (!plan.selected && !causes.some((c) => c.reason === plan.reason))
    add({ source: 'selection', reason: plan.reason, scope: 'suite' });

  // A local key change must rediscover the whole file: the key can alter
  // the test inventory. File edits must independently pass all planner
  // guards before we can union their owners with environment readers.
  if (
    state &&
    local &&
    files.size &&
    (plan.reason === 'Dynamic environment access' ||
      plan.reason === 'Observed child process' ||
      plan.reason === 'Active filesystem watcher' ||
      plan.reason === 'Observed environment changed' ||
      plan.reason === 'Declared environment changed')
  ) {
    const edits = dirty.size
      ? choose(state, inputs, state, policy, undefined, runnerConfig, undefined, scope)
      : undefined;
    if (edits && !edits.selected) {
      // The edit blocked narrowing. Keep the environment evidence, but
      // explain the decision that actually requires the entire suite.
      add({ ...edits.cause, source: 'selection', scope: 'suite', reason: edits.reason });
      return { plan: edits, causes, changes: dirty.size + changed.length };
    }
    for (const f of edits?.rediscover ?? []) files.add(f);
    const ids = new Set([...state.pending, ...(edits?.selected ?? []).map((t) => t.id)]);
    for (const f of state.pendingFiles ?? []) files.add(f);
    for (const t of state.tests) if (t.status === 'failed' || files.has(t.file)) ids.add(t.id);
    const selected = withGroups(state.tests, ids, policy);
    if (
      selected.length &&
      selected.length < state.tests.length &&
      [...files].every((f) => selected.some((t) => t.file === f))
    ) {
      const picked = new Set(selected.map((t) => t.id));
      plan = {
        ...plan,
        selected,
        rediscover: [...files],
        reused: state.tests.filter((t) => !picked.has(t.id) && t.status === 'passed').length,
        skipped: state.tests.filter((t) => !picked.has(t.id) && t.status === 'skipped').length,
      };
    }
  }
  for (const [file, owners] of scope?.compilerOwners ?? []) {
    add({
      file,
      owners,
      source: 'selection',
      scope: 'files',
      reason: 'Unresolved compiler configuration',
    });
  }
  return { plan, causes, changes: dirty.size + changed.length };
}

export function warnings(
  plan: Plan,
  causes: SelectionCause[],
  total: number,
  changes: number,
  notCached?: string,
) {
  const warnings: SelectionWarning[] = [];
  const count = plan.selected?.length ?? total;
  const gap =
    causes.find(
      (c) =>
        !c.potential &&
        c.scope === 'unknown' &&
        (c.source === 'history' ||
          c.source === 'import' ||
          c.source === 'read' ||
          c.reason === 'Unsupported filesystem entry'),
    ) ??
    causes.find((c) => !c.potential && /^(Unknown impact|Unresolved|Incomplete)/.test(c.reason)) ??
    causes.find((c) => c.reason === 'Dynamic environment access' && c.scope === 'suite') ??
    causes.find(
      (c) =>
        (c.reason === 'Dynamic environment access' && !c.potential) ||
        (c.reason === 'Observed child process' && !plan.selected),
    );
  const forced = ['Forced full run', 'Cold index', 'Configuration or runtime changed'].includes(
    plan.reason,
  );
  const advice =
    'Compare with --full. If the intended behavior is still unclear, ask the user before changing coverage.';
  if (
    (notCached && !notCached.startsWith('Run ended with an infrastructure error')) ||
    (gap && !forced && count > 0)
  ) {
    const detail =
      notCached ??
      [gap?.reason, gap?.file && gap.file + (gap.line ? ':' + gap.line : ''), gap?.setting]
        .filter(Boolean)
        .join(' · ');
    warnings.push({
      code: 'incomplete-tracking',
      message: `Check dependency tracking${total && !notCached ? ' (' + count + '/' + total + ' selected)' : ''}: ${detail}. Inspect setup, loaders and observed reads in --plan. Fix any missing tracking first. ${advice}`,
    });
  }
  if (!forced && total >= 2 && count >= total * 0.8 && changes === 1) {
    const file =
      causes.find((c) => c.scope === 'suite' && c.file)?.file ??
      causes.find((c) => c.source === 'import' && c.file)?.file ??
      plan.cause?.file ??
      causes.find((c) => c.file)?.file;
    warnings.push({
      code: 'broad-selection',
      message: `Check selection: one changed input selects ${count}/${total} tests${file ? ' (' + file + ')' : ''}. Check whether the input belongs in shared setup. ${advice}`,
    });
  }
  return warnings;
}

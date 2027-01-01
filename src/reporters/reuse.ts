import type { AggregatedResults } from '../config/types.js';

// Retained outcomes are separate from assertions observed in this invocation.
export function reuseSummary(results: AggregatedResults) {
  const reused = results.suites.reduce((n, s) => n + (s.selection?.reused ?? 0), 0);
  const retainedSkips = results.suites.reduce((n, s) => n + (s.selection?.skipped ?? 0), 0);
  const cached =
    results.success &&
    reused > 0 &&
    results.suites.every((s) => s.selection?.executed === 0 && !s.processes?.length);
  const message =
    reused || retainedSkips ? `Reused: ${reused} | Prior skips: ${retainedSkips}` : '';
  return { reused, retainedSkips, cached, message };
}

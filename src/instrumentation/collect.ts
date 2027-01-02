import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { digest } from './events.js';
import { relative, resolve, join } from 'node:path';
import type { Check } from '../incremental/engine.js';
import { z } from 'zod';

const token = z.string().uuid();
const record = z.object({
  kind: z.enum([
    'open',
    'close',
    'client',
    'jest',
    'jest-hook',
    'startup',
    'request',
    'hit',
    'incomplete',
  ]),
  id: z.union([token, z.string().regex(/^[a-f0-9]{64}$/)]),
  source: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  files: z.array(z.string()),
  manifest: z.array(z.string()),
  requests: z.array(token),
});
export class StaleBuild extends Error {}
function sourceDigest(cwd: string, file: string) {
  try {
    const path = resolve(cwd, file);
    if (
      file &&
      path.startsWith(resolve(cwd) + '/') &&
      relative(realpathSync(cwd), realpathSync(path)).replaceAll('\\', '/') === file
    )
      return digest(readFileSync(path, 'utf8'));
  } catch {
    // A vanished or inaccessible source is a build mismatch even when
    // selection was explicitly filtered and no history will be saved.
  }
  throw new StaleBuild('Server build differs from project input: ' + file);
}
export function verifySources(cwd: string, sources: readonly (readonly [string, string])[]) {
  const seen = new Set<string>();
  for (const [file, expected] of sources) {
    if (seen.has(file) || sourceDigest(cwd, file) !== expected)
      throw new StaleBuild('Server build differs from project input: ' + file);
    seen.add(file);
  }
  return [...seen].sort();
}
function evidence(dir: string) {
  return readdirSync(dir)
    .filter((f) => f !== '.active.json' && f !== '.preparing')
    .map((f) => {
      const content = readFileSync(join(dir, f), 'utf8');
      return { ...record.parse(JSON.parse(content)), hash: digest(content) };
    });
}
// Before executing a partial selection, check what actually started.
// Final collection also verifies the rest of the run and every close.
export function confirmsService(dir: string, revision: string) {
  try {
    const data = evidence(dir);
    const servers = data.filter((d) => d.kind === 'open');
    return (
      servers.length > 0 &&
      servers.every((s) => s.source === revision) &&
      !data.some((d) => d.kind === 'incomplete' || d.kind === 'close')
    );
  } catch {
    return false;
  }
}

export function collect(
  dir: string,
  cwd: string,
  checks: Check[],
  jest = false,
  revision?: string,
  explain?: (detail: string) => void,
) {
  try {
    const data = evidence(dir);
    // Compare the source used to compile each handler with the checked-out
    // file. Never open a path from a report outside the project.
    const revisions = new Map<string, string>();
    for (const hit of data) {
      if ((hit.kind !== 'hit' && hit.kind !== 'startup') || !hit.source) continue;
      const [file] = hit.files;
      if (!file || hit.files.length !== 1) return;
      if (!revisions.has(file)) revisions.set(file, sourceDigest(cwd, file));
      if (revisions.get(file) !== hit.source)
        throw new StaleBuild('Server build differs from project input: ' + file);
    }
    const servers = data.filter((d) => d.kind === 'open');
    if (revision && servers.some((d) => d.source && d.source !== revision))
      throw new StaleBuild('Server revision differs from verified service');
    if (servers.some((d) => d.source !== revision)) return;
    const entries = (kind: string) => data.filter((d) => d.kind === kind);
    const hooks = entries('jest-hook');
    const code = new Set(
      entries('hit')
        .filter((hit) => hit.source)
        .map((hit) => hit.id),
    );
    if (jest && explain) {
      const server = entries('request');
      const linked = new Set([...entries('jest'), ...hooks].flatMap((d) => d.requests));
      const missing = server.filter((r) => !linked.has(r.id)).length;
      const uncovered = server.filter((r) => !code.has(r.id)).length;
      const gaps = entries('incomplete').length;
      if (missing || uncovered || gaps)
        explain(
          `HTTP: ${server.length} completed, ${missing} without a test or hook, ${uncovered} without handler coverage, ${gaps} incomplete events`,
        );
    }
    if (!revisions.size) return;
    const actual = data
      .filter((d) => d.kind === 'hit' || d.kind === 'startup' || d.kind === 'request')
      .map((d) => d.hash)
      .sort();
    const declared = data.flatMap((d) => (d.kind === 'close' ? d.manifest : [])).sort();
    if (JSON.stringify(actual) !== JSON.stringify(declared)) return;
    const exact = (kind: string, ids: string[]) => {
      const actual = entries(kind).map((d) => d.id);
      return (
        actual.length === ids.length &&
        new Set(ids).size === ids.length &&
        ids.every((id) => actual.includes(id))
      );
    };
    if (
      entries('incomplete').length ||
      !entries('open').length ||
      !exact(
        'close',
        entries('open').map((d) => d.id),
      )
    )
      return;
    const tokens = (test: Check) => (jest ? [test.id] : (test.tokens ?? []));
    const client = jest ? 'jest' : 'client';
    if (
      entries(jest ? 'client' : 'jest').length ||
      !exact(client, checks.flatMap(tokens)) ||
      checks.some((t) => tokens(t).length !== t.attempts.length)
    )
      return;
    // Shared Jest hooks run outside the individual attempt. Keep their
    // requests in the exact ledger and attach them to every case in the file.
    const filesWithTests = new Set(hooks.length ? checks.map((t) => digest(t.file)) : []);
    if (hooks.some((h) => !jest || !filesWithTests.has(h.id))) return;
    const reports = [...entries(client), ...hooks];
    const requests = reports.flatMap((d) => d.requests);
    if (
      reports.some(
        (d) =>
          !d.requests.length ||
          (!jest && !d.files.length) ||
          !(jest ? d.requests.every((id) => code.has(id)) : d.requests.some((id) => code.has(id))),
      ) ||
      !requests.length ||
      !exact('request', requests) ||
      entries('hit').some((d) => !requests.includes(d.id))
    )
      return;
    const hits: Record<string, string[]> = Object.create(null);
    for (const t of checks) {
      const fileId = hooks.length ? digest(t.file) : undefined;
      const clients = reports.filter((d) =>
        d.kind === 'jest-hook' ? d.id === fileId : tokens(t).includes(d.id),
      );
      const ids = clients.flatMap((d) => d.requests);
      const files = [
        ...entries('startup'),
        ...clients,
        ...entries('hit').filter((d) => ids.includes(d.id)),
      ].flatMap((d) => d.files);
      if (
        !files.length ||
        files.some(
          (f) =>
            !resolve(cwd, f).startsWith(resolve(cwd) + '/') ||
            relative(realpathSync(cwd), realpathSync(resolve(cwd, f))).replaceAll('\\', '/') !==
              f.replace(/\/$/, ''),
        )
      )
        return;
      hits[t.id] = [...new Set(files)];
    }
    return { hits, verified: new Set(revisions.keys()) };
  } catch (error) {
    if (error instanceof StaleBuild) throw error;
    return;
  }
}

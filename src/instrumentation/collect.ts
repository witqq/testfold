import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { digest } from './events.js';
import { relative, resolve, join } from 'node:path';
import type { Check } from '../incremental/engine.js';
import { z } from 'zod';

const token = z.string().uuid();
const record = z.object({
  kind: z.enum(['open', 'close', 'client', 'jest', 'startup', 'request', 'hit', 'incomplete']),
  id: z.union([token, z.string().regex(/^[a-f0-9]{64}$/)]),
  source: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  files: z.array(z.string()),
  manifest: z.array(z.string()),
  requests: z.array(token),
});
class StaleBuild extends Error {}
export function collect(dir: string, cwd: string, checks: Check[], jest = false) {
  try {
    const data = readdirSync(dir)
      .filter((f) => f !== '.active.json')
      .map((f) => {
        const content = readFileSync(join(dir, f), 'utf8');
        return { ...record.parse(JSON.parse(content)), hash: digest(content) };
      });
    // Compare the source used to compile each handler with the checked-out
    // file. Never open a path from a report outside the project.
    const revisions = new Map<string, string>();
    for (const hit of data) {
      if ((hit.kind !== 'hit' && hit.kind !== 'startup') || !hit.source) continue;
      const [file] = hit.files;
      if (!file || hit.files.length !== 1) return;
      const path = resolve(cwd, file);
      if (
        !path.startsWith(resolve(cwd) + '/') ||
        relative(realpathSync(cwd), realpathSync(path)).replaceAll('\\', '/') !== file
      )
        return;
      if (!revisions.has(file)) revisions.set(file, digest(readFileSync(path, 'utf8')));
      if (revisions.get(file) !== hit.source)
        throw new StaleBuild('Server build differs from project input: ' + file);
    }
    if (!revisions.size) return;
    const actual = data
      .filter((d) => d.kind === 'hit' || d.kind === 'startup' || d.kind === 'request')
      .map((d) => d.hash)
      .sort();
    const declared = data.flatMap((d) => (d.kind === 'close' ? d.manifest : [])).sort();
    if (JSON.stringify(actual) !== JSON.stringify(declared)) return;
    const entries = (kind: string) => data.filter((d) => d.kind === kind);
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
    const requests = entries(client).flatMap((d) => d.requests);
    if (
      entries(client).some(
        (d) =>
          !d.requests.length ||
          (!jest && !d.files.length) ||
          !d.requests.some((id) => entries('hit').some((hit) => hit.id === id && hit.source)),
      ) ||
      !requests.length ||
      !exact('request', requests) ||
      entries('hit').some((d) => !requests.includes(d.id))
    )
      return;
    const hits: Record<string, string[]> = Object.create(null);
    for (const t of checks) {
      const clients = entries(client).filter((d) => tokens(t).includes(d.id));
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
    return hits;
  } catch (error) {
    if (error instanceof StaleBuild) throw error;
    return;
  }
}

import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { digest } from './events.js';
import { relative, resolve, join } from 'node:path';
import type { Check } from '../incremental/engine.js';
import { z } from 'zod';

const token = z.string().uuid();
const record = z.object({
  kind: z.enum(['open', 'close', 'client', 'request', 'hit', 'incomplete']),
  id: token,
  files: z.array(z.string()),
  manifest: z.array(z.string()),
  requests: z.array(token),
});
export function collect(dir: string, cwd: string, checks: Check[]) {
  try {
    const data = readdirSync(dir).map((f) => {
      const content = readFileSync(join(dir, f), 'utf8');
      return { ...record.parse(JSON.parse(content)), hash: digest(content) };
    });
    const actual = data
      .filter((d) => d.kind === 'hit' || d.kind === 'request')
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
    const tokens = checks.flatMap((t) => t.tokens ?? []);
    if (!exact('client', tokens) || checks.some((t) => t.tokens?.length !== t.attempts.length))
      return;
    const requests = entries('client').flatMap((d) => d.requests);
    if (
      entries('client').some(
        (d) =>
          !d.requests.length ||
          !d.files.length ||
          !d.requests.some((id) => entries('hit').some((hit) => hit.id === id)),
      ) ||
      !requests.length ||
      !exact('request', requests) ||
      entries('hit').some((d) => !requests.includes(d.id))
    )
      return;
    const hits: Record<string, string[]> = Object.create(null);
    for (const t of checks) {
      const clients = entries('client').filter((d) => t.tokens!.includes(d.id));
      const ids = clients.flatMap((d) => d.requests);
      const files = [...clients, ...entries('hit').filter((d) => ids.includes(d.id))].flatMap(
        (d) => d.files,
      );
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
  } catch {
    return;
  }
}

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import type { Check } from '../incremental/engine.js';
import { z } from 'zod';

const token = z.string().uuid();
const record = z.object({
  kind: z.enum(['open', 'close', 'client', 'request', 'hit', 'incomplete']),
  id: token,
  files: z.array(z.string()).default([]),
  requests: z.array(token).default([]),
});
export function collect(dir: string, cwd: string, checks: Check[]) {
  try {
    const data = readdirSync(dir).map((f) =>
      record.parse(JSON.parse(readFileSync(join(dir, f), 'utf8'))),
    );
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
          (f) => !resolve(cwd, f).startsWith(resolve(cwd) + '/') || !existsSync(resolve(cwd, f)),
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

import { randomUUID, createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function digest(content: string) {
  return createHash('sha256').update(content).digest('hex');
}

export function emit(
  dir: string,
  kind: string,
  id: string = randomUUID(),
  files: string[] = [],
  requests: string[] = [],
  manifest: string[] = [],
  source?: string,
) {
  const content = JSON.stringify({ kind, id, files, requests, manifest, source });
  writeFileSync(join(dir, randomUUID() + '.json'), content, { flag: 'wx', mode: 0o600 });
  return digest(content);
}

import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Index } from './inputs.js';
import type { Suite } from '../config/types.js';
import { z } from 'zod';

const records = z.array(
  z.tuple([z.enum(['file', 'directory', 'unknown']), z.string(), z.string()]),
);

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

export function incorporateReads(dir: string, state: Index) {
  try {
    const files = readdirSync(dir);
    const markers = files.filter((file) => file.endsWith('.jsonl'));
    const workers = readFileSync(join(dir, 'workers'), 'utf8').trim().split('\n');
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
      for (const [kind, file, owner] of records.parse(
        input
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      )) {
        if (kind === 'unknown') {
          state.incomplete = true;
          continue;
        }
        if (!file || file === owner) continue;
        const key = kind === 'directory' ? file + '/' : file;
        // New or removed paths already force a complete inventory scan.
        if (!Object.hasOwn(state.inputs.files, key) && key !== './') continue;
        const readers = observed.get(key) ?? new Set<string>();
        readers.add(owner);
        observed.set(key, readers);
      }
    }
    // Store separate edges. Static graph entries may be reused on later scans.
    for (const [file, owners] of observed) {
      const prior = Object.hasOwn(state.reads, file) ? state.reads[file]! : [];
      state.reads[file] = [...new Set([...prior, ...owners])];
    }
  } catch {
    state.incomplete = true;
  }
}

// Deliberately dependency-free. This module is also used inside a Node test container.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { relative, resolve, isAbsolute, sep } from 'node:path';

export type ReadKind = 'file' | 'directory' | 'unknown';
export type Observe = (kind: ReadKind, path: string) => void;
const installed = Symbol.for('testfold.fs.observers');
type Listeners = Set<(kind: ReadKind, input: unknown) => void>;
const runtime = globalThis as typeof globalThis & { [installed]?: Listeners };

function patch() {
  const listeners: Listeners = new Set();
  let notifying = false;
  for (const [api, suffixes] of [
    [fs, ['', 'Sync']],
    [fs.promises, ['']],
  ] as const) {
    const target = api as unknown as Record<string, unknown>;
    for (const [operation, kind] of Object.entries({
      readFile: 'file',
      createReadStream: 'file',
      open: 'file',
      openAsBlob: 'file',
      readdir: 'directory',
      opendir: 'directory',
      readlink: 'file',
      copyFile: 'file',
      cp: 'directory',
      glob: 'unknown',
    }) as [string, ReadKind][]) {
      for (const suffix of suffixes) {
        const key = operation + suffix;
        const original = target[key];
        if (typeof original !== 'function') continue;
        target[key] = new Proxy(original, {
          apply(fn, self, args) {
            if (!notifying) {
              notifying = true;
              try {
                if (operation !== 'open' || !writeOnly(args[1]))
                  for (const notify of listeners) notify(kind, args[0]);
              } finally {
                notifying = false;
              }
            }
            return Reflect.apply(fn, self, args);
          },
        });
      }
    }
  }
  syncBuiltinESMExports();
  return listeners;
}

function writeOnly(flags: unknown) {
  return typeof flags === 'number'
    ? (flags & fs.constants.O_WRONLY) !== 0
    : typeof flags === 'string' && /^[wa]/.test(flags) && !flags.includes('+');
}

export function watchReads(root: string, observe: Observe, ignore?: string) {
  const listeners = (runtime[installed] ??= patch());
  const notify = (kind: ReadKind, input: unknown) => {
    try {
      if (kind === 'unknown') {
        observe(kind, '');
        return;
      }
      // A file descriptor is attributed at open, before it can cross an async boundary.
      if (typeof input === 'number' || (input && typeof input === 'object' && 'fd' in input))
        return;
      const name = Buffer.isBuffer(input)
        ? input.toString()
        : typeof input === 'string'
          ? input
          : fileURLToPath(input as URL);
      const path = resolve(name);
      if (ignore && (path === ignore || path.startsWith(ignore + sep))) return;
      const local = relative(root, path).split(sep).join('/');
      if (
        isAbsolute(local) ||
        local === '..' ||
        local.startsWith('../') ||
        local.split('/').some((s) => s === 'node_modules' || s === '.git')
      )
        return;
      observe(kind, local || '.');
    } catch {
      observe('unknown', '');
    }
  };
  listeners.add(notify);
  return () => listeners.delete(notify);
}

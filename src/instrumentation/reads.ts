// Deliberately dependency-free. This module is also used inside a Node test container.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { relative, isAbsolute, sep } from 'node:path';

export type ReadKind = 'file' | 'directory' | 'copy' | 'unknown';
export type Observe = (kind: ReadKind, path: string) => void;
const installed = Symbol.for('testfold.fs.observers');
type Operation = ReadKind | 'glob';
type Listeners = Set<(kind: Operation, input: unknown) => void>;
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
      cp: 'copy',
      glob: 'glob',
    }) as [string, Operation][]) {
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

export function watchReads(
  root: string,
  observe: Observe,
  ignore?: string,
  options?: { inventory?: boolean },
) {
  const physicalRoot = fs.realpathSync.native(root);
  const physicalIgnore = ignore && fs.realpathSync.native(ignore);
  const listeners = (runtime[installed] ??= patch());
  const notify = (kind: Operation, input: unknown) => {
    try {
      // Parent hooks have a complete name inventory. Content reads still
      // arrive separately. Worker observations must also cover opaque globs.
      if (kind === 'glob' && options?.inventory) return;
      if (kind === 'unknown' || kind === 'glob') {
        observe('unknown', '');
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
      // Resolve the whole name before testing containment. Even the project
      // root can be reached through a different spelling or a symlink.
      let path;
      try {
        path = fs.realpathSync.native(name);
      } catch (error) {
        // Probes for absent names are covered by inventory changes.
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
        throw error;
      }
      if (physicalIgnore && (path === physicalIgnore || path.startsWith(physicalIgnore + sep)))
        return;
      const file = relative(physicalRoot, path).split(sep).join('/');
      if (
        isAbsolute(file) ||
        file === '..' ||
        file.startsWith('../') ||
        file.split('/').some((s) => s === 'node_modules' || s === '.git')
      )
        return;
      // Node can copy an entire tree natively without any nested fs calls.
      // Keep the trailing slash distinct from a read of the directory listing.
      if (kind === 'copy' && fs.statSync(path).isDirectory()) observe(kind, (file || '.') + '/');
      else observe(kind === 'copy' ? 'file' : kind, file || '.');
    } catch {
      observe('unknown', '');
    }
  };
  listeners.add(notify);
  return () => listeners.delete(notify);
}

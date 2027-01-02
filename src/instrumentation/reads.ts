// Deliberately dependency-free. This module is also used inside a Node test container.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { relative, isAbsolute, sep, join } from 'node:path';

export type ReadKind = 'file' | 'directory' | 'copy' | 'watch' | 'unknown';
export type Observe = (kind: ReadKind, path: string) => void;
const installed = Symbol.for('testfold.fs.observers');
type Operation = ReadKind | 'glob';
type Listeners = Set<(kind: Operation, input: unknown, globOptions?: unknown) => void>;
const runtime = globalThis as typeof globalThis & { [installed]?: Listeners };
const physical = fs.realpathSync.native;

function patch() {
  const listeners: Listeners = new Set();
  let notifying = false;
  function observe<T>(fn: T, kind: Operation, key: string): T {
    if (typeof fn !== 'function') return fn;
    return new Proxy(fn, {
      apply(original, self, args) {
        if (!notifying && listeners.size) {
          notifying = true;
          try {
            const input = key === 'loadEnvFile' ? (args[0] ?? '.env') : args[0];
            if ((key !== 'open' && key !== 'openSync') || !writeOnly(args[1]))
              for (const notify of listeners)
                notify(kind, input, key === 'globSync' ? args[1] : undefined);
          } finally {
            notifying = false;
          }
        }
        return Reflect.apply(original, self, args);
      },
    });
  }
  // Node loads these bytes in native code without calling the JS fs API.
  if (typeof process.loadEnvFile === 'function')
    process.loadEnvFile = observe(process.loadEnvFile, 'file', 'loadEnvFile');

  for (const [api, suffixes] of [
    [fs, ['', 'Sync']],
    [fs.promises, ['']],
  ] as const) {
    const target = api as unknown as Record<string, unknown>;
    for (const [operation, kind] of Object.entries({
      // Permission and presence probes are dependencies even if no bytes
      // are read or the operation eventually reports an error.
      access: 'file',
      exists: 'file',
      realpath: 'file',
      statfs: 'unknown',
      watch: 'watch',
      watchFile: 'watch',
      stat: 'file',
      lstat: 'file',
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
        if (
          operation === 'realpath' &&
          'native' in original &&
          typeof original.native === 'function'
        )
          original.native = observe(original.native, kind, key);
        target[key] = observe(original, kind, key);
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

// A synchronous, relative glob in private output can only see generated
// names if no directory on its search path redirects outside the output.
// Leave callbacks, recursive patterns and deferred traversal opaque.
function privateGlob(pattern: unknown, options: unknown, ignore: string) {
  if (!options || typeof options !== 'object' || Object.keys(options).some((k) => k !== 'cwd'))
    return false;
  const cwd = Object.getOwnPropertyDescriptor(options, 'cwd')?.value;
  if (typeof cwd !== 'string') return false;
  const base = physical(cwd);
  if (!base.startsWith(ignore + sep)) return false;
  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  let depth = 0;
  for (const item of patterns) {
    if (typeof item !== 'string' || item.includes('**')) return false;
    const parts = item.split('/');
    if (parts.some((part) => !/^[a-zA-Z0-9_.*?-]+$/.test(part) || part === '..' || part === '.'))
      return false;
    depth = Math.max(depth, parts.length);
  }
  const queue = [{ dir: base, depth }];
  for (const entry of queue) {
    if (entry.depth <= 1) continue;
    for (const child of fs.readdirSync(entry.dir, { withFileTypes: true })) {
      if (child.isSymbolicLink()) return false;
      if (child.isDirectory())
        queue.push({ dir: join(entry.dir, child.name), depth: entry.depth - 1 });
    }
  }
  return true;
}

export function watchReads(
  root: string,
  observe: Observe,
  ignore?: string,
  options?: { inventory?: boolean },
) {
  const physicalRoot = physical(root);
  const physicalIgnore = ignore && physical(ignore);
  const listeners = (runtime[installed] ??= patch());
  const notify = (kind: Operation, input: unknown, globOptions?: unknown) => {
    try {
      // Parent hooks have a complete name inventory. Content reads still
      // arrive separately. Worker observations must also cover opaque globs.
      if (kind === 'glob' && options?.inventory) return;
      if (kind === 'glob' && physicalIgnore && privateGlob(input, globOptions, physicalIgnore))
        return;
      if (kind === 'watch') {
        observe('watch', '');
        return;
      }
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
        path = physical(name);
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

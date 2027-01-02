import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { relative } from 'node:path';
import { watchReads } from '../instrumentation/reads.js';
import { duringChildObservation } from '../instrumentation/children.js';
import type { Inputs } from './inputs.js';
import { readInputs } from './reads.js';

// Configuration and hooks run in the parent. A shared module may read once
// on behalf of several suites, even when their hooks execute concurrently.
export class SharedReads {
  private files = new Set<string>();
  private unknown = false;
  private child = false;
  observeChildren<T>(call: () => T) {
    return duringChildObservation(() => {
      this.child = true;
    }, call);
  }
  async prepare<T>(cwd: string, call: () => T) {
    const hooks = registerHooks({
      resolve: (name, context, next) => {
        const result = next(name, context);
        if (result.url.startsWith('file:')) {
          const file = relative(cwd, fileURLToPath(result.url)).replaceAll('\\', '/');
          if (!file.split('/').includes('node_modules')) {
            if (file.startsWith('../')) this.unknown = true;
            else this.files.add(file);
          }
        }
        return result;
      },
    });
    try {
      return await this.during(cwd, call);
    } finally {
      hooks.deregister();
    }
  }
  async during<T>(cwd: string, call: () => T, onChild?: () => void): Promise<Awaited<T>> {
    const stop = watchReads(
      cwd,
      (kind, path) => {
        if (kind === 'unknown' || kind === 'watch') this.unknown = true;
        else if (kind !== 'directory') this.files.add(path);
      },
      undefined,
      { inventory: true },
    );
    try {
      return await (onChild ? duringChildObservation(onChild, call) : this.observeChildren(call));
    } finally {
      stop();
    }
  }

  merge(previous: Inputs, partial: boolean) {
    for (const file of previous.shared ?? []) this.files.add(file);
    if (partial) this.unknown ||= !!previous.sharedUnknown;
  }

  apply(inputs: Inputs) {
    if (this.child) inputs.sharedChild = true;
    inputs.shared = [
      ...new Set(
        [...this.files]
          .flatMap((file) => readInputs(file, inputs.files))
          .filter((file) => Object.hasOwn(inputs.files, file)),
      ),
    ];
    inputs.sharedUnknown = this.unknown;
  }
}

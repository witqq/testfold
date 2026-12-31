import { watchReads } from '../instrumentation/reads.js';
import type { Inputs } from './inputs.js';
import { readInputs } from './reads.js';

// Configuration and hooks run in the parent. A shared module may read once
// on behalf of several suites, even when their hooks execute concurrently.
export class SharedReads {
  private files = new Set<string>();
  private unknown = false;
  async during<T>(cwd: string, call: () => T): Promise<Awaited<T>> {
    const stop = watchReads(
      cwd,
      (kind, path) => {
        if (kind === 'unknown') this.unknown = true;
        else if (kind !== 'directory') this.files.add(path);
      },
      undefined,
      { inventory: true },
    );
    try {
      return await call();
    } finally {
      stop();
    }
  }

  merge(previous: Inputs, partial: boolean) {
    for (const file of previous.shared ?? []) this.files.add(file);
    if (partial) this.unknown ||= !!previous.sharedUnknown;
  }

  apply(inputs: Inputs) {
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

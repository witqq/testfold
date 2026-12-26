/**
 * File Utilities
 */

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Ensure directory exists
 */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

/**
 * Clean and recreate directory
 */
export async function cleanDir(path: string): Promise<void> {
  if (existsSync(path)) {
    await rm(path, { recursive: true, force: true });
  }
  await mkdir(path, { recursive: true });
}

/**
 * Write file with parent directory creation
 */
export async function writeFileWithDir(path: string, content: string): Promise<void> {
  await ensureDir(dirname(path));
  await writeFile(path, content);
}

/** Serialize history publication only. A stale owner can only remove its
 * own nonce, never the next owner's file or unrelated lock contents. */
export async function acquireArtifactsLock(runs: string): Promise<() => Promise<void>> {
  const lock = join(runs, '.testfold-lock');
  const owner = join(lock, `${process.pid}-${randomUUID()}`);
  while (true) {
    try {
      await mkdir(lock, { mode: 0o700 });
      await writeFile(owner, '', { flag: 'wx' });
      return async () => {
        await unlink(owner);
        await removeEmpty(lock);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    try {
      const info = await lstat(lock);
      if (!info.isDirectory()) throw new Error('Invalid Testfold history lock');
      const files = await readdir(lock);
      if (files.length === 0) {
        if (Date.now() - info.mtimeMs > 5000) await removeEmpty(lock);
      } else {
        const match = /^(\d+)-[a-f0-9-]{36}$/.exec(files[0]!);
        if (files.length !== 1 || !match) throw new Error('Unrecognized Testfold history lock');
        if (!processExists(Number(match[1]))) {
          await unlink(join(lock, files[0]!));
          await removeEmpty(lock);
          continue;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function removeEmpty(dir: string) {
  try {
    await rmdir(dir);
  } catch (error) {
    if (!['ENOTEMPTY', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

import { createRequire } from 'node:module';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { writersStopped } from '../core/run-artifacts.js';
import { processExists } from '../utils/files.js';

// A project may rebuild or rotate the index while an external operation is
// unresolved. Admission therefore has its own unversioned, non-rotating store.
export class Effects {
  private db: DatabaseSync;
  constructor(private root: string) {
    const path = join(root, '.testfold-effects.sqlite');
    if (existsSync(path) && !lstatSync(path).isFile())
      throw Error('Invalid external effects registry');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    this.db = new DatabaseSync(path);
    this.db.exec(
      'PRAGMA busy_timeout=5000;CREATE TABLE IF NOT EXISTS effects(scope TEXT PRIMARY KEY,run TEXT NOT NULL)',
    );
  }
  static exists(root: string) {
    return existsSync(join(root, '.testfold-effects.sqlite'));
  }
  async reserve(scopes: string[], external: Set<string>, run: string, ack?: string) {
    const prior = this.db.prepare('SELECT run FROM effects WHERE scope=?');
    // Recheck the acknowledged generation after inspecting detached writers.
    if (ack) {
      if (
        !/^[a-f0-9-]{36}$/.test(ack) ||
        !scopes.some((scope) => external.has(scope) && prior.get(scope)?.run === ack)
      )
        throw Error('No matching unresolved external action');
      const dir = join(this.root, 'runs', ack);
      if (existsSync(dir)) {
        const record = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
        if (
          record.runId !== ack ||
          (record.status === 'running' && processExists(record.pid)) ||
          !(await writersStopped(dir))
        )
          throw Error('External operation still active');
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (ack && !scopes.some((scope) => external.has(scope) && prior.get(scope)?.run === ack))
        throw Error('External action already acknowledged');
      for (const scope of scopes) {
        const previous = prior.get(scope)?.run;
        if (previous && (!external.has(scope) || previous !== ack))
          throw Error('Reconcile external effects first, then use --acknowledge ' + previous);
        if (ack && previous === ack)
          this.db.prepare('DELETE FROM effects WHERE scope=? AND run=?').run(scope, ack);
        if (external.has(scope)) this.db.prepare('INSERT INTO effects VALUES(?,?)').run(scope, run);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  release(run: string) {
    this.db.prepare('DELETE FROM effects WHERE run=?').run(run);
  }
  close() {
    this.db.close();
  }
}

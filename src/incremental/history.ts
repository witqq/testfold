import { createRequire } from 'node:module';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Index } from './inputs.js';
import { hash, type Check } from './engine.js';
import { writersStopped } from '../core/run-artifacts.js';
import { processExists } from '../utils/files.js';

export class History {
  private db?: DatabaseSync;
  constructor(
    private root: string,
    readOnly: boolean,
  ) {
    const dir = join(root, '.incremental'),
      path = join(dir, 'v1.sqlite');
    if (readOnly && !existsSync(path)) return;
    if (!readOnly) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory() || (existsSync(path) && !lstatSync(path).isFile()))
      throw Error('Invalid Testfold history path');
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const db = (this.db = new DatabaseSync(path, { readOnly }));
    db.exec('PRAGMA busy_timeout=5000');
    if (!readOnly)
      db.exec(`
 CREATE TABLE IF NOT EXISTS runs(seq INTEGER PRIMARY KEY,family TEXT,run TEXT,started INTEGER,reason TEXT,state TEXT,phase TEXT,exit INTEGER);
 CREATE INDEX IF NOT EXISTS families ON runs(family,seq);
 CREATE TABLE IF NOT EXISTS attempts(seq INTEGER,batch INTEGER,identity TEXT,statuses TEXT,duration REAL);
 CREATE TABLE IF NOT EXISTS effects(scope TEXT PRIMARY KEY, run TEXT);
 `);
  }
  close() {
    this.db?.close();
  }
  async previous(family: string): Promise<Index | undefined> {
    const row = this.db
      ?.prepare('SELECT * FROM runs WHERE family=? ORDER BY seq DESC LIMIT 1')
      .get(family);
    if (
      !row ||
      typeof row.state !== 'string' ||
      typeof row.run !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(row.run)
    )
      return;
    const dir = join(this.root, 'runs', row.run);
    try {
      const record = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
      if (record.runId !== row.run) return;
      if (row.phase === 'prepared') {
        if (
          record.status !== (row.exit === 0 ? 'passed' : 'failed') ||
          record.exitCode !== row.exit ||
          ![0, 1].includes(record.exitCode)
        )
          return;
      } else if (
        row.phase !== 'checkpoint' ||
        record.status !== 'running' ||
        processExists(record.pid) ||
        !(await writersStopped(dir))
      )
        return;
      const { version, digest, index } = JSON.parse(row.state);
      if (version !== 1 || digest !== hash(index) || !index.tests?.length) return;
      return index as Index;
    } catch {
      return;
    }
  }
  begin(family: string, run: string, reason: string) {
    return Number(
      this.db!.prepare('INSERT INTO runs(family,run,started,reason) VALUES(?,?,?,?)').run(
        family,
        run,
        Date.now(),
        reason,
      ).lastInsertRowid,
    );
  }
  async guard(scope: string, run: string, ack?: string) {
    const db = this.db!;
    const prior = db.prepare('SELECT run FROM effects WHERE scope=?').get(scope)?.run;
    if (prior) {
      if (!ack || prior !== ack || !/^[a-f0-9-]{36}$/.test(ack))
        throw Error('Reconcile external effects first, then use --acknowledge ' + prior);
      const dir = join(this.root, 'runs', ack);
      if (
        existsSync(dir) &&
        (processExists(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).pid) ||
          !(await writersStopped(dir)))
      )
        throw Error('External operation still active');
      db.prepare('DELETE FROM effects WHERE scope=? AND run=?').run(scope, ack);
    }
    db.prepare('INSERT INTO effects VALUES(?,?)').run(scope, run);
  }
  release(scope: string, run: string) {
    this.db!.prepare('DELETE FROM effects WHERE scope=? AND run=?').run(scope, run);
  }
  append(seq: number, batch: number, tests: Check[]) {
    const db = this.db!,
      add = db.prepare('INSERT INTO attempts VALUES(?,?,?,?,?)');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const t of tests) add.run(seq, batch, t.id, JSON.stringify(t.attempts), t.duration);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  save(seq: number, state: Index | undefined, exit?: number) {
    const db = this.db!;
    db.prepare('UPDATE runs SET state=?,phase=?,exit=? WHERE seq=?').run(
      state ? JSON.stringify({ version: 1, digest: hash(state), index: state }) : null,
      exit === undefined ? 'checkpoint' : 'prepared',
      exit ?? null,
      seq,
    );
    db.prepare(
      'UPDATE runs SET state=NULL WHERE seq<? AND family=(SELECT family FROM runs WHERE seq=?) AND state IS NOT NULL',
    ).run(seq, seq);
  }
}

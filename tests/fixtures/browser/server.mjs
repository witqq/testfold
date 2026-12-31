import { AsyncResource } from 'node:async_hooks';
import { setImmediate, setTimeout } from 'node:timers';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { serverCoverage } from './server.js';
import { answer as a } from './a.mjs';
import { answer as b } from './b.mjs';
import { syncBuiltinESMExports } from 'node:module';
import { shared } from './shared.mjs';
import fs, { readFileSync } from 'node:fs';
const db = new DatabaseSync('/tmp/test.sqlite');
db.exec("create table items(id text primary key); insert into items values ('a'), ('b')");
const coverage = serverCoverage({ root: './data', prefix: 'data' });
const jobs = [];
const detached = new AsyncResource('outside');
let pending = 0,
  overlap = false;
const server = createServer((req, res) => {
  if (req.url === '/overlap') return res.end(String(overlap));
  if (req.url === '/ready') return res.end('ready');
  if (req.url === '/foreign') return res.end(req.headers['x-testfold-id'] ? 'leaked' : 'safe');
  coverage.request(req, res, async () => {
    const key = req.url.at(1);
    if (req.url === '/redirect') {
      res.writeHead(302, { location: process.env.FOREIGN_URL });
      return res.end();
    }
    if (req.url.endsWith('.js')) {
      res.setHeader('content-type', 'application/javascript');
      return res.end(readFileSync('./' + key + '.js'));
    }
    if (req.url.endsWith('/api')) {
      const file = fs.readdirSync('./data').find((name) => name === key + '.json');
      const value = JSON.parse(await fs.promises.readFile('./data/' + file, 'utf8'));
      if (key === 'b') {
        const [name] = fs.readdirSync('./data/copied');
        fs.cpSync('./data/copied', '/tmp/copy', { recursive: true });
        if (JSON.parse(readFileSync('/tmp/copy/' + name, 'utf8')).id !== key)
          throw Error('Unexpected copied data');
      }
      if (value.id !== key) throw Error('Unexpected data');
      const item = db.prepare('select id from items where id=?').get(key);
      if (key === 'a' && ['write', 'marker'].includes(process.env.FAULT)) {
        const original = fs.writeFileSync;
        fs.writeFileSync = () => {
          throw Error('write denied');
        };
        syncBuiltinESMExports();
        try {
          if (process.env.FAULT === 'marker') coverage.incomplete();
          else shared();
        } catch (error) {
          if (error.message !== 'write denied') throw error;
        } finally {
          fs.writeFileSync = original;
          syncBuiltinESMExports();
        }
      } else shared();
      if (process.env.FAULT === 'lost') detached.runInAsyncScope(() => b(item.id));
      if (process.env.FAULT === 'late')
        jobs.push(
          new Promise((done) =>
            res.once('finish', () =>
              setImmediate(() => {
                b(item.id);
                done();
              }),
            ),
          ),
        );
      if (++pending > 1) overlap = true;
      return setTimeout(() => {
        pending--;
        res.end((key === 'a' ? a : b)(item.id));
      }, 300);
    }
    res.setHeader('content-type', 'text/html');
    res.end('<script type="module" src="/' + key + '.js"></script>');
  });
});
server.listen(3017, '0.0.0.0');
process.once('SIGTERM', () =>
  server.close(async () => {
    await coverage.close(() => Promise.all(jobs));
    db.close();
  }),
);

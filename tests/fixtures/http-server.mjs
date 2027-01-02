import { createServer } from 'node:http';
import { parentPort, workerData } from 'node:worker_threads';
import { serverCoverage } from 'testfold/server';
const coverage = serverCoverage({ serviceRevision: workerData.revision });
const handlers = new Map();
for (const [path, url] of workerData.handlers) handlers.set(path, (await import(url)).answer);
const responses = [];
let resume;
const server = createServer((req, res) =>
  coverage.request(req, res, () => {
    responses.push(req.url);
    if (req.url === '/health') return res.end('ready');
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/one' });
      return res.end();
    }
    if (req.url === '/pending') {
      res.setHeader('content-type', 'text/event-stream');
      res.write('data: ' + handlers.get('/two')() + '\n\n');
      return;
    }
    if (req.url === '/background') {
      const value = handlers.get('/two')();
      resume = () => res.end(value);
      res.write('ready');
      return;
    }
    if (req.url === '/one') resume?.();
    if (req.url === '/events') {
      req.resume();
      req.once('end', () => {
        const last = req.headers['last-event-id'];
        const value = handlers.get('/two')();
        res.setHeader('content-type', 'text/event-stream');
        res.write('id: ' + (last ? '2' : '1') + '\n');
        res.end('data: ' + value + '\n\n');
      });
      return;
    }
    const value = handlers.get(req.url)();
    res.end(workerData.broken ? 'broken' : value);
  }),
);
server.listen(workerData.port, '127.0.0.1', () => parentPort.postMessage('ready'));
parentPort.once('message', () =>
  server.close(async () => {
    await coverage.close(async () => {});
    parentPort.postMessage(responses);
  }),
);

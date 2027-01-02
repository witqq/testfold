import { createServer } from 'node:http';
import { parentPort, workerData } from 'node:worker_threads';
import { serverCoverage } from 'testfold/server';
const coverage = serverCoverage();
const handlers = new Map();
for (const [path, url] of workerData.handlers) handlers.set(path, (await import(url)).answer);
const responses = [];
const server = createServer((req, res) =>
  coverage.request(req, res, () => {
    responses.push(req.url);
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/one' });
      return res.end();
    }
    res.end(handlers.get(req.url)());
  }),
);
server.listen(workerData.port, '127.0.0.1', () => parentPort.postMessage('ready'));
parentPort.once('message', () =>
  server.close(async () => {
    await coverage.close(async () => {});
    parentPort.postMessage(responses);
  }),
);

import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { digest, emit } from './events.js';

type Attempt = { id: string; requests: string[]; pending: number };
type Message = {
  request: object;
  response: { statusCode: number; headers: Record<string, string> | Buffer[] };
};

// Bind at dispatch, not at socket creation or response delivery. A connection
// may serve several tests. Never inject headers or change redirect behavior.
export function observeHttp(dir: string) {
  const context = new AsyncLocalStorage<Attempt>();
  const owners = new WeakMap<object, Attempt>();
  let active: Attempt | undefined;
  const lost = () => {
    emit(dir, 'incomplete');
  };
  function start(message: unknown) {
    const attempt = context.getStore();
    if (!attempt || attempt !== active) return lost();
    attempt.pending++;
    owners.set((message as Message).request, attempt);
  }
  function finish(message: unknown) {
    const { request, response } = message as Message;
    const attempt = owners.get(request);
    if (!attempt || attempt !== active) return lost();

    const headers = response.headers;
    let id: string | undefined;
    if (Array.isArray(headers)) {
      for (let i = 0; i < headers.length; i += 2)
        if (String(headers[i]).toLowerCase() === 'x-testfold-id') id = String(headers[i + 1]);
    } else id = headers['x-testfold-id'];
    if (
      !id ||
      !/^[a-f0-9-]{36}$/.test(id) ||
      (response.statusCode >= 300 && response.statusCode < 400)
    )
      return lost();
    attempt.requests.push(id);
    if (!Array.isArray(headers)) {
      const stream = response as unknown as import('node:http').IncomingMessage;
      stream.once('end', () => complete(message));
    }
  }
  function complete(message: unknown) {
    const { request } = message as Message;
    const attempt = owners.get(request);
    if (!attempt || active !== attempt) return lost();
    owners.delete(request);
    attempt.pending--;
  }
  subscribe('http.client.request.start', start);
  subscribe('http.client.response.finish', finish);
  subscribe('undici:request:create', start);
  subscribe('undici:request:headers', finish);
  subscribe('undici:request:trailers', complete);
  return {
    run<T>(file: string, names: string[], fn: () => T) {
      if (active) lost();
      active = { id: digest(JSON.stringify([file, names])), requests: [], pending: 0 };
      return context.run(active, fn);
    },
    end() {
      if (!active || active.pending || !active.requests.length) lost();
      else emit(dir, 'jest', active.id, [], active.requests);
      active = undefined;
    },
  };
}

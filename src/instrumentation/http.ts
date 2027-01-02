import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { digest, emit } from './events.js';

type Attempt = { id: string; shared: boolean; requests: string[]; pending: number };
type Message = {
  request: object;
  response: { statusCode: number; headers: Record<string, string> | Buffer[] };
};

// Bind at dispatch, not at socket creation or response delivery. A connection
// may serve several tests. Never inject headers or change redirect behavior.
export function observeHttp(dir: string) {
  const context = new AsyncLocalStorage<Attempt>();
  const owners = new WeakMap<object, Attempt>();
  const draining = new Set<Attempt>();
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
    if (!attempt || (attempt !== active && !draining.has(attempt))) return lost();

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
    if (!attempt || (active !== attempt && !draining.has(attempt))) return lost();
    owners.delete(request);
    attempt.pending--;
  }
  subscribe('http.client.request.start', start);
  subscribe('http.client.response.finish', finish);
  subscribe('undici:request:create', start);
  subscribe('undici:request:headers', finish);
  subscribe('undici:request:trailers', complete);
  function report(attempt: Attempt) {
    if (attempt.pending || (!attempt.shared && !attempt.requests.length)) lost();
    else if (attempt.requests.length)
      emit(dir, attempt.shared ? 'jest-hook' : 'jest', attempt.id, [], attempt.requests);
  }
  return {
    run<T>(file: string, names: string[] | undefined, fn: () => T) {
      if (active) lost();
      active = {
        id: names ? digest(JSON.stringify([file, names])) : digest(file),
        shared: !names,
        requests: [],
        pending: 0,
      };
      return context.run(active, fn);
    },
    end() {
      // A hook may have dispatched a background request for the entire file.
      // Only a response already in flight can finish outside that hook.
      if (!active) lost();
      else if (active.shared && active.pending) draining.add(active);
      else report(active);
      active = undefined;
    },
    finishFile() {
      for (const attempt of draining) report(attempt);
      draining.clear();
    },
  };
}

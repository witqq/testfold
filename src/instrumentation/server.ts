import { watchReads } from './reads.js';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, posix } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { digest, emit } from './events.js';

function testOnly(runtime = false) {
  const dir = process.env.TESTFOLD_COVERAGE_DIR;
  if (runtime && dir && process.env.NODE_ENV === 'production' && process.env.TESTFOLD_RUN_ID) {
    const marker = JSON.parse(readFileSync(join(dir, '.active.json'), 'utf8'));
    if (marker.run === process.env.TESTFOLD_RUN_ID) return dir;
    throw Error('Wrong Testfold coverage run');
  }
  if (process.env.NODE_ENV !== 'test' || !dir)
    throw Error(
      'Testfold instrumentation requires NODE_ENV=test and a private TESTFOLD_COVERAGE_DIR',
    );
  return dir;
}
const key = Symbol.for('testfold.hit');
type Runtime = typeof globalThis & { [key]?: (file: string, source?: string) => void };
export function serverCoverage(
  data?: { serviceRevision?: string } & (
    { root: string; prefix: string } | { root?: never; prefix?: never }
  ),
) {
  const dir = testOnly(true);
  const runtime = globalThis as Runtime;
  if (runtime[key]) throw Error('Coverage already active');
  const instance = randomUUID();
  const context = new AsyncLocalStorage<{ id: string; open: boolean; seen: Set<string> }>();
  let active = 0,
    closed = false;
  const manifest: string[] = [];
  let lost = false;
  function record(kind: string, id?: string, files?: string[], source?: string) {
    try {
      manifest.push(emit(dir, kind, id, files, [], [], source));
    } catch (error) {
      lost = true;
      throw error;
    }
  }
  const incomplete = () => record('incomplete');
  emit(
    dir,
    'open',
    instance,
    [],
    [],
    [],
    data?.serviceRevision ? digest(data.serviceRevision) : undefined,
  );
  // Before dispatch, all clients depend on setup. Later unbound callbacks
  // may be lost request work and must invalidate the trace.
  const startup = new Set<string>();
  let started = false;
  runtime[key] = (file, source) => {
    const scope = context.getStore();
    const identity = JSON.stringify([file, source]);
    if (!started && !closed) {
      if (!startup.has(identity)) record('startup', instance, [file], source);
      startup.add(identity);
      return;
    }
    if (!scope?.open || closed) return incomplete();
    if (!scope.seen.has(identity)) {
      record('hit', scope.id, [file], source);
      scope.seen.add(identity);
    }
  };
  const stop =
    data?.root !== undefined &&
    watchReads(
      resolve(data.root),
      (kind, file) => {
        if (kind === 'unknown' || kind === 'watch') return incomplete();
        // posix.join preserves a copied tree's trailing slash even if this
        // request already listed the same directory.
        runtime[key]!(posix.join(data.prefix, file));
      },
      dir,
    );
  return {
    request<T>(req: IncomingMessage, res: ServerResponse, handle: () => T) {
      // Setup requests are common inputs. Never classify readiness by URL.
      if (!started && !closed && existsSync(join(dir, '.preparing'))) {
        active++;
        const done = () => {
          active--;
          if (!res.writableFinished || started) incomplete();
        };
        res.once('close', done);
        return handle();
      }
      started = true;
      const supplied = req.headers['x-testfold-id'];
      const id = supplied ?? randomUUID();
      if (closed || typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) {
        incomplete();
        return handle();
      }
      if (!supplied) res.setHeader('x-testfold-id', id);
      const scope = { id, open: true, seen: new Set<string>() };
      // Request body events may originate from the socket's async resource,
      // which predates dispatch and can be shared across several requests.
      req.emit = new Proxy(req.emit, {
        apply(original, receiver, args) {
          if (receiver === req && (args[0] === 'data' || args[0] === 'end'))
            return context.run(scope, () => Reflect.apply(original, receiver, args));
          return Reflect.apply(original, receiver, args);
        },
      });
      active++;
      const finish = () => {
        if (!scope.open) return;
        active--;
        scope.open = false;
        if (res.writableFinished) record('request', id);
        else incomplete();
      };
      res.once('finish', finish);
      res.once('close', finish);
      return context.run(scope, handle);
    },
    incomplete,
    async close(drain: () => Promise<void>) {
      await drain();
      if (active || closed) incomplete();
      closed = true;
      if (stop) stop();
      if (lost) return;
      emit(dir, 'close', instance, [], [], manifest);
    },
  };
}

// Transform only application modules in a separate test build. Runtime counters
// are process-local and synchronous so a late callback cannot silently lose a hit.
export function instrument(code: string, file: string) {
  testOnly();
  if (!file || file.startsWith('/') || file.includes('..') || file.includes('\\'))
    throw Error('Use a project-relative source path');
  const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');
  const source = digest(code);
  const output = ts.transpileModule(code, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    transformers: {
      before: [
        (ctx) => {
          const f = ctx.factory;
          const hit = () =>
            f.createExpressionStatement(
              f.createCallExpression(
                f.createElementAccessExpression(
                  f.createIdentifier('globalThis'),
                  f.createCallExpression(
                    f.createPropertyAccessExpression(f.createIdentifier('Symbol'), 'for'),
                    undefined,
                    [f.createStringLiteral('testfold.hit')],
                  ),
                ),
                undefined,
                [f.createStringLiteral(file), f.createStringLiteral(source)],
              ),
            );
          const visit: import('typescript').Visitor = (node) => {
            if (ts.isBlock(node) && node.parent && ts.isFunctionLike(node.parent)) {
              const block = ts.visitEachChild(node, visit, ctx);
              const statements = [...block.statements];
              let i = 0;
              while (i < statements.length) {
                const stmt = statements[i]!;
                if (!ts.isExpressionStatement(stmt) || !ts.isStringLiteral(stmt.expression)) break;
                i++;
              }
              statements.splice(i, 0, hit());
              return f.updateBlock(block, statements);
            }
            if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
              const arrow = ts.visitEachChild(node, visit, ctx);
              return f.updateArrowFunction(
                arrow,
                arrow.modifiers,
                arrow.typeParameters,
                arrow.parameters,
                arrow.type,
                arrow.equalsGreaterThanToken,
                f.createBlock([
                  hit(),
                  f.createReturnStatement(arrow.body as import('typescript').Expression),
                ]),
              );
            }
            return ts.visitEachChild(node, visit, ctx);
          };
          return (root) => ts.visitEachChild(root, visit, ctx);
        },
      ],
    },
  });
  return (
    'if(!process.env.TESTFOLD_COVERAGE_DIR||(process.env.NODE_ENV!=="test"&&!(process.env.NODE_ENV==="production"&&process.env.TESTFOLD_RUN_ID&&globalThis[Symbol.for("testfold.hit")])))throw Error("Test-only build");\n' +
    output.outputText
  );
}

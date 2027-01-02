import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  SourceFile,
  Expression,
  FunctionDeclaration,
  ArrowFunction,
  Statement,
} from 'typescript';
import { z } from 'zod';
import { callKey } from '../instrumentation/calls.js';
import { hash, type Check, type Policy } from './engine.js';
import type { Index, Inputs, Plan, environmentScope } from './inputs.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const mapping = z.record(digest, digest);
export const shapeSchema = z.object({
  structure: digest,
  bodies: mapping,
  cases: mapping,
  names: mapping,
});
export type Shape = z.infer<typeof shapeSchema>;
export const traceSchema = z.object({
  tests: z.record(digest, z.array(digest)),
  outside: z.array(digest),
});
export type Trace = z.infer<typeof traceSchema>;

// Recognize a closed subset of plain computations. Do not infer purity from
// the absence of side effects on the previous run: the new body matters too.
export function shape(
  ts: typeof import('typescript'),
  ast: SourceFile,
  file: string,
): Shape | undefined {
  const functions = new Map<string, FunctionDeclaration | ArrowFunction>();
  const bindings = new Set<string>();
  // Property reads must stay on plain data constructed by a local
  // computation. Following prototypes can expose shared runtime state.
  const fields = new Map<string, Set<string>>();
  const initializers = new Set<string>();
  const descendants = new Map<string, Set<string>>();
  let callees = initializers;
  const cases: Shape['cases'] = {};
  const bodies: Shape['bodies'] = {};
  const names: Shape['names'] = {};
  const literal = (e: Expression) =>
    ts.isStringLiteralLike(e) ||
    ts.isNumericLiteral(e) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(
      e.kind,
    );
  const allowedImport = (n: Expression) =>
    ts.isStringLiteral(n) &&
    (/^[.]{1,2}\//.test(n.text) || n.text === 'vitest' || n.text === '@jest/globals');
  const declaration = (name: string, fn: FunctionDeclaration | ArrowFunction) => {
    if (
      !fn.body ||
      functions.has(name) ||
      fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
      fn.asteriskToken
    )
      return false;
    functions.set(name, fn);
    return true;
  };
  function expression(e: Expression, locals: Set<string>): boolean {
    if (literal(e)) return true;
    if (ts.isIdentifier(e)) return locals.has(e.text) || bindings.has(e.text);
    if (ts.isParenthesizedExpression(e)) return expression(e.expression, locals);
    if (ts.isPrefixUnaryExpression(e))
      return (
        e.operator !== ts.SyntaxKind.PlusPlusToken &&
        e.operator !== ts.SyntaxKind.MinusMinusToken &&
        expression(e.operand, locals)
      );
    if (ts.isBinaryExpression(e))
      return (
        (e.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
          e.operatorToken.kind > ts.SyntaxKind.LastAssignment) &&
        expression(e.left, locals) &&
        expression(e.right, locals)
      );
    if (ts.isConditionalExpression(e))
      return [e.condition, e.whenTrue, e.whenFalse].every((x) => expression(x, locals));
    if (ts.isTemplateExpression(e))
      return e.templateSpans.every((s) => expression(s.expression, locals));
    if (ts.isPropertyAccessExpression(e))
      return (
        ts.isIdentifier(e.expression) &&
        locals.has(e.expression.text) &&
        fields.get(e.expression.text)?.has(e.name.text) === true
      );
    if (
      ts.isCallExpression(e) &&
      ts.isIdentifier(e.expression) &&
      functions.has(e.expression.text)
    ) {
      callees.add(callKey(file, e.expression.text));
      return e.arguments.every((x) => expression(x, locals));
    }
    if (ts.isTypeOfExpression(e)) return expression(e.expression, locals);
    if (ts.isObjectLiteralExpression(e))
      return e.properties.every(
        (p) =>
          ts.isPropertyAssignment(p) &&
          ts.isIdentifier(p.name) &&
          expression(p.initializer, locals),
      );
    if (ts.isElementAccessExpression(e))
      return ts.isNumericLiteral(e.argumentExpression) && expression(e.expression, locals);
    // Global and sticky patterns mutate lastIndex across calls.
    if (ts.isRegularExpressionLiteral(e))
      return !/[gy]/.test(e.text.slice(e.text.lastIndexOf('/') + 1));
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
      const { name, expression: receiver } = e.expression;
      if (!expression(receiver, locals)) return false;
      // Primitive conversions only. Never invoke an arbitrary callback.
      if (name.text === 'map')
        return e.arguments.length === 1 && e.arguments[0]!.getText(ast) === 'Number';
      return (
        ['split', 'test'].includes(name.text) && e.arguments.every((x) => expression(x, locals))
      );
    }
    return false;
  }
  function simple(s: Statement, locals: Set<string>): boolean {
    if (ts.isReturnStatement(s)) return !!s.expression && expression(s.expression, locals);
    if (ts.isThrowStatement(s))
      return (
        ts.isNewExpression(s.expression) &&
        s.expression.expression.getText(ast) === 'Error' &&
        !!s.expression.arguments?.every((a) => expression(a, locals))
      );
    if (ts.isIfStatement(s))
      return (
        expression(s.expression, locals) &&
        simple(s.thenStatement, new Set(locals)) &&
        (!s.elseStatement || simple(s.elseStatement, new Set(locals)))
      );
    if (ts.isBlock(s)) return s.statements.every((child) => simple(child, locals));
    if (ts.isVariableStatement(s) && s.declarationList.flags & ts.NodeFlags.Const)
      return s.declarationList.declarations.every((d) => {
        if (!ts.isIdentifier(d.name) || !d.initializer || !expression(d.initializer, locals))
          return false;
        const init = d.initializer;
        if (ts.isCallExpression(init) && ts.isIdentifier(init.expression)) {
          const body = functions.get(init.expression.text)?.body;
          const last = body && ts.isBlock(body) ? body.statements.at(-1) : undefined;
          const result = last && ts.isReturnStatement(last) ? last.expression : undefined;
          if (result && ts.isObjectLiteralExpression(result))
            fields.set(
              d.name.text,
              new Set(
                result.properties.flatMap((p) =>
                  ts.isPropertyAssignment(p) &&
                  ts.isIdentifier(p.name) &&
                  !Object.hasOwn(Object.prototype, p.name.text)
                    ? [p.name.text]
                    : [],
                ),
              ),
            );
        }
        locals.add(d.name.text);
        return true;
      });
    return false;
  }
  for (const s of ast.statements) {
    if (ts.isEmptyStatement(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s))
      continue;
    if (ts.isImportDeclaration(s) && allowedImport(s.moduleSpecifier)) continue;
    if (ts.isExportDeclaration(s) && !s.moduleSpecifier) continue;
    if (ts.isFunctionDeclaration(s) && s.name && declaration(s.name.text, s)) continue;
    if (ts.isVariableStatement(s) && s.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of s.declarationList.declarations) {
        const v = d.initializer;
        if (!v) return;
        if (
          ts.isCallExpression(v) &&
          v.expression.getText(ast) === 'require' &&
          v.arguments.length === 1 &&
          allowedImport(v.arguments[0]!)
        )
          continue;
        if (!ts.isIdentifier(d.name)) return;
        if (ts.isArrowFunction(v) && declaration(d.name.text, v)) continue;
        if (!expression(v, bindings)) return;
        bindings.add(d.name.text);
      }
      continue;
    }
    if (!ts.isExpressionStatement(s)) return;
    const e = s.expression;
    if (ts.isStringLiteral(e)) continue;
    if (
      ts.isBinaryExpression(e) &&
      e.left.getText(ast) === 'module.exports' &&
      e.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isObjectLiteralExpression(e.right) &&
      e.right.properties.every((p) => ts.isShorthandPropertyAssignment(p))
    )
      continue;
    if (
      !ts.isCallExpression(e) ||
      !['test', 'it'].includes(e.expression.getText(ast)) ||
      e.arguments.length !== 2
    )
      return;
    const [title, callback] = e.arguments;
    if (
      !title ||
      !ts.isStringLiteralLike(title) ||
      !callback ||
      !ts.isArrowFunction(callback) ||
      callback.modifiers?.length ||
      callback.parameters.length
    )
      return;
    const body = callback.body;
    const statement =
      ts.isBlock(body) && body.statements.length === 1 ? body.statements[0] : undefined;
    const check = statement && ts.isExpressionStatement(statement) ? statement.expression : body;
    if (
      !ts.isCallExpression(check) ||
      !ts.isPropertyAccessExpression(check.expression) ||
      !check.arguments.every(literal)
    )
      return;
    const expect = check.expression.expression;
    if (
      !ts.isCallExpression(expect) ||
      expect.expression.getText(ast) !== 'expect' ||
      expect.arguments.length !== 1
    )
      return;
    // Accessing a returned field still invokes the same function. Keep
    // computed keys and additional calls outside the supported shape.
    let call = expect.arguments[0]!;
    if (ts.isPropertyAccessExpression(call) && !Object.hasOwn(Object.prototype, call.name.text))
      call = call.expression;
    if (
      !ts.isCallExpression(call) ||
      !ts.isIdentifier(call.expression) ||
      !call.arguments.every(literal)
    )
      return;
    const id = callKey(file, [title.text]);
    if (cases[id]) return;
    cases[id] = hash(call.expression.text);
  }
  if (!functions.size && !Object.keys(cases).length) return;
  const structure: string[] = [];
  let cursor = 0;
  for (const [name, fn] of functions) {
    fields.clear();
    const body = fn.body!;
    const args = new Set(fn.parameters.map((p) => p.name.getText(ast)));
    if (fn.parameters.some((p) => !ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken))
      return;
    const key = callKey(file, name);
    names[key] = hash(name);
    callees = new Set();
    descendants.set(key, callees);
    if (!(ts.isBlock(body) ? simple(body, args) : expression(body, args))) continue;
    const start = body.getStart(ast);
    structure.push(ast.text.slice(cursor, start));
    cursor = body.end;
    bodies[key] = hash(ast.text.slice(start, cursor));
  }
  // An apparently pure wrapper must not introduce an unverified callee.
  for (let size = -1; size !== Object.keys(bodies).length;) {
    size = Object.keys(bodies).length;
    for (const [id, deps] of descendants)
      if ([...deps].some((dep) => !bodies[dep])) delete bodies[id];
  }
  if ([...initializers].some((key) => !bodies[key])) return;
  structure.push(ast.text.slice(cursor));
  return { structure: hash(structure), bodies, cases, names };
}

// Replace evidence for every executed ID. Never retain old calls if a
// worker omits a record, a trace is truncated or an attempt is ambiguous.
export function collectCalls(dir: string, state: Index, ran: Check[]) {
  const calls = (state.calls ??= { tests: {}, outside: [] });
  const ids = new Set(ran.map((t) => t.id));
  for (const id of ids) delete calls.tests[id];
  try {
    const outside = new Set(calls.outside);
    const tests: Trace['tests'] = {};
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const trace = traceSchema.parse(JSON.parse(readFileSync(join(dir, name), 'utf8')));
      for (const key of trace.outside) outside.add(key);
      for (const [id, hits] of Object.entries(trace.tests)) {
        if (!ids.has(id) || tests[id]) throw Error('Ambiguous call trace');
        tests[id] = hits;
      }
    }
    calls.outside = [...outside];
    Object.assign(calls.tests, tests);
  } catch {
    delete state.calls;
  }
}

export function narrow(
  plan: Plan,
  state: Index | undefined,
  inputs: Inputs,
  scope: ReturnType<typeof environmentScope>,
  policy: Policy,
  changes: number,
): Plan {
  if (
    !state?.calls ||
    !scope?.isolated ||
    scope.compilerOwners.size ||
    scope.uncertain ||
    changes !== 1 ||
    !plan.selected?.length ||
    !plan.rediscover?.length ||
    state.pending.length ||
    state.pendingFiles?.length ||
    state.jestSetup?.length ||
    state.vitest?.setup.length ||
    state.vitest?.config.length ||
    state.children ||
    policy.rules?.length ||
    policy.inputs?.length ||
    policy.independent?.length ||
    policy.coverage ||
    policy.groupByFile ||
    state.tests.some((t) => t.status !== 'passed' || t.attempts.length > 1) ||
    inputs.base.length
  )
    return plan;
  const paths = Object.keys(inputs.files).filter((f) => inputs.files[f] !== state.inputs.files[f]);
  if (paths.length !== 1 || plan.reason !== paths[0]) return plan;
  const path = paths[0]!;
  const prior = state.inputs.shapes?.[path],
    next = inputs.shapes?.[path];
  if (
    !prior ||
    !next ||
    prior.structure !== next.structure ||
    scope.ownership(path).scope !== 'files'
  )
    return plan;
  const changed = Object.keys(next.bodies).filter((key) => next.bodies[key] !== prior.bodies[key]);
  if (
    changed.length !== 1 ||
    !prior.bodies[changed[0]!] ||
    state.calls.outside.includes(changed[0]!)
  )
    return plan;
  const selected: Check[] = [];
  for (const file of new Set(plan.selected.map((t) => t.file))) {
    const tests = state.tests.filter((t) => t.file === file);
    const cases = inputs.shapes?.[file]?.cases;
    if (!cases || Object.keys(cases).length !== tests.length || !plan.rediscover.includes(file))
      return plan;
    const modules = new Set([file]);
    const names: Shape['names'] = {};
    const safe = new Set<string>();
    for (const mod of modules) {
      const src = inputs.shapes?.[mod];
      if (!src) return plan;
      Object.assign(names, src.names);
      for (const key of Object.keys(src.bodies)) safe.add(key);
      for (const dep of [...(inputs.edges[mod] ?? []), ...(state.vitest?.edges[mod] ?? [])])
        modules.add(dep);
    }
    if (!modules.has(path)) return plan;
    for (const t of tests) {
      const hits = state.calls.tests[t.id];
      if (!cases[t.id] || !hits?.some((h) => names[h] === cases[t.id])) return plan;
      if (hits.some((h) => names[h] && !safe.has(h))) return plan;
      if (hits.includes(changed[0]!)) selected.push(t);
    }
  }
  if (!selected.length || selected.length === plan.selected.length) return plan;
  return {
    ...plan,
    selected,
    rediscover: [],
    reason: 'Executed changed function in ' + path,
    reused: state.tests.length - selected.length,
  };
}

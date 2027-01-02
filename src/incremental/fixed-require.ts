import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { Identifier, Node, SourceFile } from 'typescript';

export const fixedLoader = 'Unverified createRequire';

// Recognize a closed set of uses, not just the spelling of a variable.
// Reject shadowing, exports and escapes rather than guessing the binding.
// A literal target is a candidate until the engine confirms it.
export function fixedRequire(
  ts: typeof import('typescript'),
  ast: SourceFile,
  file: string,
  files: Record<string, string>,
) {
  const parents = new Map<Node, Node>();
  const names = new Map<string, Identifier[]>();
  const strings = new Map<string, number>();
  function visit(node: Node) {
    if (ts.isIdentifier(node)) {
      const refs = names.get(node.text) ?? [];
      refs.push(node);
      names.set(node.text, refs);
    }
    if (ts.isStringLiteralLike(node)) strings.set(node.text, (strings.get(node.text) ?? 0) + 1);
    ts.forEachChild(node, (child) => {
      parents.set(child, node);
      visit(child);
    });
  }
  visit(ast);
  const parent = (n: Node) => parents.get(n) ?? ast;
  function binding(expr: Node) {
    const decl = parent(expr);
    if (!ts.isVariableDeclaration(decl) || decl.initializer !== expr) return;
    const list = parent(decl);
    const stmt = parent(list);
    if (
      !ts.isVariableDeclarationList(list) ||
      !(list.flags & ts.NodeFlags.Const) ||
      !ts.isVariableStatement(stmt) ||
      stmt.modifiers?.length ||
      parent(stmt) !== ast
    )
      return;
    return decl.name;
  }
  function uses(id: Identifier) {
    return names.get(id.text)!.filter((n) => n !== id);
  }
  function factory(spec: Node) {
    const declaration = parent(spec);
    if (ts.isImportDeclaration(declaration)) {
      const clause = declaration.importClause;
      const imports = clause?.namedBindings;
      if (
        clause?.name ||
        clause?.isTypeOnly ||
        !imports ||
        !ts.isNamedImports(imports) ||
        imports.elements.length !== 1
      )
        return;
      const item = imports.elements[0]!;
      if (!item.isTypeOnly && (item.propertyName ?? item.name).text === 'createRequire')
        return uses(item.name);
    }
    if (
      !ts.isCallExpression(declaration) ||
      declaration.arguments.length !== 1 ||
      !ts.isIdentifier(declaration.expression) ||
      declaration.expression.text !== 'require'
    )
      return;
    const member = parent(declaration);
    if (ts.isPropertyAccessExpression(member) && member.name.text === 'createRequire')
      return [member];
    const pattern = binding(declaration);
    if (!pattern || !ts.isObjectBindingPattern(pattern) || pattern.elements.length !== 1) return;
    const item = pattern.elements[0]!;
    if (
      !item.initializer &&
      !item.dotDotDotToken &&
      ts.isIdentifier(item.name) &&
      (item.propertyName ?? item.name).getText(ast) === 'createRequire'
    )
      return uses(item.name);
    return;
  }
  return (spec: Node) => {
    const factories = factory(spec);
    if (!factories?.length) return;
    const requests = [];
    const calls = new Set<Node>();
    for (const ref of factories) {
      const make = parent(ref);
      if (!ts.isCallExpression(make) || make.expression !== ref || make.arguments.length !== 1)
        return;
      calls.add(make);
      const base = make.arguments[0]!;
      if (
        base.getText(ast) !== 'import.meta.url' &&
        !(
          ts.isIdentifier(base) &&
          base.text === '__filename' &&
          names.get('__filename')?.length === 1
        )
      )
        return;
      const id = binding(make);
      if (id && !ts.isIdentifier(id)) return;
      const loaders = id ? uses(id) : [make];
      if (!loaders.length) return;
      for (const loader of loaders) {
        const call = parent(loader);
        // The matching outer call validates load(load.resolve(literal)).
        if (id && ts.isPropertyAccessExpression(call) && call.name.text === 'resolve') {
          const nested = parent(call);
          const outer = parent(nested);
          if (
            ts.isCallExpression(nested) &&
            nested.arguments.length === 1 &&
            ts.isCallExpression(outer) &&
            outer.arguments[0] === nested &&
            ts.isIdentifier(outer.expression) &&
            outer.expression.text === id.text
          )
            continue;
          return;
        }
        if (!ts.isCallExpression(call) || call.expression !== loader || call.arguments.length !== 1)
          return;
        let arg = call.arguments[0]!;
        if (
          id &&
          ts.isCallExpression(arg) &&
          arg.arguments.length === 1 &&
          ts.isPropertyAccessExpression(arg.expression) &&
          arg.expression.name.text === 'resolve' &&
          ts.isIdentifier(arg.expression.expression) &&
          arg.expression.expression.text === id.text
        )
          arg = arg.arguments[0]!;
        const line = ast.getLineAndCharacterOfPosition(arg.getStart(ast)).line + 1;
        if (ts.isStringLiteralLike(arg) && arg.text.endsWith('.node')) return { native: arg };
        if (
          !ts.isStringLiteralLike(arg) ||
          strings.get(arg.text) !== 1 ||
          !/^\.{1,2}\/.*\.(?:json|[cm]?js)$/.test(arg.text) ||
          arg.text.includes('\\')
        )
          return;
        const target = posix.join(posix.dirname(file), arg.text);
        if (!Object.hasOwn(files, target) || target.startsWith('../')) return;
        requests.push({
          id: createHash('sha256').update(arg.text).digest('hex'),
          target,
          line,
          kind: fixedLoader,
        });
      }
    }
    return { requests, calls };
  };
}

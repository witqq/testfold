import type { Node, SourceFile, TypeChecker, Identifier } from 'typescript';
import type { Inputs } from './inputs.js';

type Mark = (node: Node, kind: string) => void;
type Compiler = typeof import('typescript');

const evaluators = new Set(['eval', 'Function', 'Worker']);
const globals = new Set(['global', 'globalThis']);
const moduleLoader = 'getBuiltinModule';
// These return a mock or a declaration, not the framework controller.
const factories = new Set(['fn', 'spyOn', 'test', 'it', 'describe', 'expect']);
export const environmentNames = new Set([
  'process',
  'require',
  'module',
  ...globals,
  ...evaluators,
]);

// Bind small groups of independent modules against their existing syntax
// trees. Scripts must be bound alone so globals cannot cross file boundaries.
export function environmentScan(ts: Compiler, envReads: NonNullable<Inputs['envReads']>) {
  const files = new Map<string, SourceFile>();
  const work: Array<(checker: TypeChecker) => void> = [];
  let characters = 0;
  function flush() {
    if (!files.size) return;
    const options = {
      allowJs: true,
      noLib: true,
      noResolve: true,
      types: [],
      target: ts.ScriptTarget.Latest,
    };
    const checker = ts
      .createProgram([...files.keys()], options, {
        ...ts.createCompilerHost(options),
        getSourceFile: (name) => files.get(name),
        fileExists: (name) => files.has(name),
        readFile: () => undefined,
      })
      .getTypeChecker();
    for (const check of work) check(checker);
    files.clear();
    work.length = 0;
    characters = 0;
  }
  function add(
    ast: SourceFile,
    file: string,
    nodes: Node[],
    frameworkObjects: Set<string>,
    mark: Mark,
  ) {
    if (!nodes.length || ast.isDeclarationFile) return;
    const script = !ts.isExternalModule(ast);
    if (script) flush();
    files.set(ast.fileName, ast);
    characters += ast.text.length;
    work.push((checker) =>
      readEnvironment(ts, ast, nodes, checker, envReads, file, frameworkObjects, mark),
    );
    if (script || files.size >= 32 || characters >= 1024 * 1024) flush();
  }
  return { add, flush };
}

function readEnvironment(
  ts: Compiler,
  ast: SourceFile,
  nodes: Node[],
  checker: TypeChecker,
  envReads: NonNullable<Inputs['envReads']>,
  file: string,
  frameworkObjects: Set<string>,
  mark: Mark,
) {
  // Imports are hoisted. Resolve their local names before visiting any reads.
  const processes = new Set(['process']);
  const environments = new Set<string>();
  const loaders = new Set<string>();
  for (const statement of ast.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteralLike(statement.moduleSpecifier) ||
      !['node:process', 'process'].includes(statement.moduleSpecifier.text)
    )
      continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) processes.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) processes.add(bindings.name.text);
    else
      for (const part of bindings.elements) {
        if (part.isTypeOnly) continue;
        const key = (part.propertyName ?? part.name).text;
        // Even signal 0 observes external process state. A named import
        // has no process receiver at the call site and can escape via aliases.
        if (key === 'kill') mark(part, 'Process state or signal: kill');
        if (key === 'env') environments.add(part.name.text);
        if (key === 'default') processes.add(part.name.text);
        if (key === moduleLoader) loaders.add(part.name.text);
      }
  }
  function property(node: Node | undefined, target: Node) {
    if (node && ts.isPropertyAccessExpression(node) && node.expression === target)
      return node.name.text;
    if (
      node &&
      ts.isElementAccessExpression(node) &&
      node.expression === target &&
      ts.isStringLiteralLike(node.argumentExpression)
    )
      return node.argumentExpression.text;
    return undefined;
  }
  function transparent(node: Node) {
    return (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node)
    );
  }
  function unwrap(node: Node) {
    while (transparent(node)) node = node.expression;
    return node;
  }
  function importMeta(node: Node) {
    node = unwrap(node);
    return ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword;
  }
  // A method gets the receiver as an implicit argument. Even an environment
  // dictionary can expose inherited methods instead of variable values.
  function exposesReceiver(member: Node, key: string, scalar = false) {
    if (Object.hasOwn(Object.prototype, key)) return true;
    while (member.parent && transparent(member.parent)) member = member.parent;
    const call = member.parent;
    return (
      !scalar &&
      !!call &&
      ts.isCallExpression(call) &&
      call.expression === member &&
      // A discarded result still lets a listener receive process as this.
      // loadEnvFile is tracked separately as a filesystem read.
      (!ts.isExpressionStatement(call.parent) || key !== 'loadEnvFile')
    );
  }
  // A replacement method can read this.env even if the original only
  // returned a measurement. Include writes inside destructuring targets.
  function assigned(member: Node) {
    for (let node = member; node.parent; node = node.parent) {
      const p = node.parent;
      if (ts.isBinaryExpression(p))
        return (
          p.left === node &&
          p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        );
      if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === node;
      if (
        !transparent(p) &&
        !ts.isArrayLiteralExpression(p) &&
        !ts.isObjectLiteralExpression(p) &&
        !ts.isPropertyAssignment(p) &&
        !ts.isSpreadElement(p) &&
        !ts.isSpreadAssignment(p)
      )
        return false;
    }
    return false;
  }
  function processObject(node: Node) {
    node = unwrap(node);
    if (ts.isIdentifier(node)) return processes.has(node.text) && !localBinding(node);
    if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
    const base = unwrap(node.expression);
    return (
      ts.isIdentifier(base) &&
      globals.has(base.text) &&
      !localBinding(base) &&
      property(node, node.expression) === 'process'
    );
  }
  function localBinding(node: Identifier) {
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    const decl = symbol?.valueDeclaration;
    if (
      !decl ||
      decl.getSourceFile() !== ast ||
      ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Ambient
    )
      return false;
    return (
      ts.isParameter(decl) ||
      ts.isBindingElement(decl) ||
      (ts.isVariableDeclaration(decl) && !!decl.initializer) ||
      ts.isFunctionDeclaration(decl) ||
      ts.isFunctionExpression(decl) ||
      ts.isMethodDeclaration(decl) ||
      ts.isPropertyDeclaration(decl)
    );
  }
  for (const n of nodes) {
    // A qualified type name can have several parts, e.g. jest.Mocked<T>.
    let name = n;
    while (name.parent && ts.isQualifiedName(name.parent)) name = name.parent;
    if (name.parent && (ts.isTypeQueryNode(name.parent) || ts.isTypeReferenceNode(name.parent)))
      continue;
    let target = n;
    while (target.parent && transparent(target.parent) && target.parent.expression === target)
      target = target.parent;
    const parent = target.parent;
    if (!parent) {
      mark(n, 'Indirect execution or global access');
      return;
    }
    const reference =
      !ts.isTypeOfExpression(parent) &&
      !ts.isTypeNode(parent) &&
      !ts.isPropertySignature(parent) &&
      !ts.isMethodSignature(parent) &&
      !(ts.isPropertyAccessExpression(parent) && parent.name === n) &&
      !(ts.isPropertyAssignment(parent) && parent.name === n) &&
      !(ts.isBindingElement(parent) && parent.propertyName === n);
    // A reference can escape before invocation, e.g. (0, eval)(source).
    // Global self-references can also expose process through another alias.
    if (
      reference &&
      ts.isIdentifier(n) &&
      (environmentNames.has(n.text) || loaders.has(n.text) || frameworkObjects.has(n.text)) &&
      !localBinding(n)
    ) {
      if (evaluators.has(n.text) || loaders.has(n.text))
        mark(n, 'Indirect execution or global access');
      const key = property(parent, target);
      // A callback can invoke any loader on an escaped framework object.
      if (frameworkObjects.has(n.text)) {
        // Fluent methods can hand the controller to arbitrary code. Do not
        // assume a returned value is harmless because no child ran yet.
        const call = parent.parent;
        if (
          key === undefined ||
          frameworkObjects.has(key) ||
          (!factories.has(key) &&
            (!call ||
              !ts.isCallExpression(call) ||
              call.expression !== parent ||
              !ts.isExpressionStatement(call.parent)))
        )
          mark(n, 'Indirect execution or global access');
      }
      if (
        globals.has(n.text) &&
        (key === undefined ||
          Object.hasOwn(Object.prototype, key) ||
          globals.has(key) ||
          evaluators.has(key) ||
          key === 'require' ||
          key === 'module' ||
          frameworkObjects.has(key))
      )
        mark(n, 'Indirect execution or global access');
      // Direct require calls are classified with the rest of the import graph.
      // Passing the loader to a callback loses that proof.
      if (
        n.text === 'require' &&
        !(ts.isCallExpression(parent) && parent.expression === n) &&
        key !== 'resolve'
      )
        mark(n, 'Indirect execution or global access');
      if (n.text === 'module' && key !== 'exports') mark(n, 'Indirect execution or global access');
    }
    const meta = ts.isMetaProperty(n) && importMeta(n);
    if (meta || (reference && processObject(n))) {
      const key = property(parent, target);
      if (!meta && key === 'kill') {
        mark(n, 'Process state or signal: kill');
        continue;
      }
      const scalar = meta
        ? key === 'resolve'
        : key === 'cwd' ||
          key === 'uptime' ||
          key === 'cpuUsage' ||
          key === 'memoryUsage' ||
          key === 'getuid' ||
          key === 'geteuid' ||
          key === 'getgid' ||
          key === 'getegid';
      if (
        !key ||
        key === 'default' ||
        key === moduleLoader ||
        (!meta && scalar && assigned(parent)) ||
        exposesReceiver(parent, key, scalar)
      )
        mark(n, 'Indirect execution or global access');
    }
    if (
      (reference && ts.isIdentifier(n) && environments.has(n.text) && !localBinding(n)) ||
      ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) &&
        property(n, n.expression) === 'env' &&
        (processObject(n.expression) || importMeta(n.expression)))
    ) {
      const names = new Set(envReads[file] ?? []);
      const name = property(parent, target);
      if (name !== undefined) {
        if (exposesReceiver(parent, name)) mark(n, 'Computed or escaped environment');
        else names.add(name);
      } else if (
        ts.isPropertyAccessExpression(n) &&
        processObject(n.expression) &&
        ((ts.isElementAccessExpression(parent) && parent.expression === target) ||
          (ts.isBinaryExpression(parent) &&
            parent.operatorToken.kind === ts.SyntaxKind.InKeyword &&
            parent.right === target))
      ) {
        mark(n, 'Computed process environment key');
      } else if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
        for (const part of parent.name.elements) {
          const key = part.propertyName ?? part.name;
          if (part.dotDotDotToken || !(ts.isIdentifier(key) || ts.isStringLiteralLike(key)))
            mark(n, 'Indirect execution or global access');
          else if (Object.hasOwn(Object.prototype, key.text))
            mark(n, 'Computed or escaped environment');
          else names.add(key.text);
        }
      } else mark(n, 'Computed or escaped environment');
      if (names.size) envReads[file] = [...names];
    }
  }
}

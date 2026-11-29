/**
 * The walk of a program's code that checkOutcomes and drawStates share (walkCalls). It reads code in two passes:
 *
 *     function implementation(answer: LatchAnswers) {
 *       settle(answer);                                   // a call: settle is walked now
 *       setTimeout(confirm, 10);                          // a name used as a value: confirm is walked after the calls
 *       const rules = { refuse: () => answer.jammed() };  // held by `rules`: not walked here
 *       return rules.refuse();                            // the binding's name is used: refuse is walked now
 *     }
 *
 * A name walked after the calls keeps the calls that led to the code that named it (`through`).
 *
 * - own sources (program.ts): the program's files except declaration files and those of packages;
 * - the engine's folder (program.ts, engineFolderOf): its functions are the engine's, never walked;
 * - what a name holds: the function it declares, or what is written in the value of a const, a property or a class,
 *   up to a call or another function: its functions (an object literal's methods, a class's) and the names there.
 */
import ts from "typescript";
import { folderOf, type Program } from "./program";

/** Gets every call in the walked bodies; a call it returns true for is the check's own and is not followed. */
type StopAt = (call: ts.CallExpression, through: readonly ts.CallExpression[]) => boolean;

/** One walk in progress: what every function of this module reads and adds to. */
interface Walk extends Program {
  readonly engineFolder: string;
  readonly stopAt: StopAt;
  /** The bodies walked and the values named, each taken once. */
  readonly walked: Set<ts.Node>;
  /** The values the walked code names without calling them, walked after the calls, each with the calls that led to
   * the name. */
  readonly namedLater: Array<{ value: ts.Node; through: readonly ts.CallExpression[] }>;
  /** What the walk could not follow to a body in the own sources. */
  readonly unfollowed: ts.Node[];
}

/** `node` without the parentheses and casts around it, `(settle as Decide)`: they change its type, not its value. */
function withoutCasts(node: ts.Node): ts.Node {
  let inner = node;
  while (
    ts.isParenthesizedExpression(inner) ||
    ts.isAssertionExpression(inner) ||
    ts.isSatisfiesExpression(inner) ||
    ts.isNonNullExpression(inner)
  ) {
    inner = inner.expression;
  }
  return inner;
}

/**
 * What `site` leads to, one of four answers:
 * - `site` itself, when it names nothing: a function written in place;
 * - undefined, for the name a declaration declares, which is no use of it, and for a name with no declared value;
 * - the declaration of a `let`, a parameter or a destructured name: it may hold another value than its initializer;
 * - the value a const, a property or a field holds, without its casts (see withoutCasts), read through aliases.
 *
 * An alias is a value that is another name: `const decide = settle as Decide`, `{ refuse: rules.refuse }` and
 * `{ refuse }`. It is read through to what the last name holds. The value is read from the declaration: an annotation,
 * `const finish: Implementation<R> = () => ...`, hides it from its type. `seen` holds the aliases read so far.
 */
function targetOf(walk: Walk, site: ts.Node, seen: ReadonlySet<ts.Node> = new Set()): ts.Node | undefined {
  // `site` written as a shorthand member, `{ play }`: its name names the value the member is given.
  const symbol = ts.isShorthandPropertyAssignment(site)
    ? walk.checker.getShorthandAssignmentValueSymbol(site)
    : walk.checker.getSymbolAtLocation(site);
  if (symbol === undefined) {
    return site;
  }
  // An imported name is an alias of the one its module declares.
  const declared = (symbol.flags & ts.SymbolFlags.Alias ? walk.checker.getAliasedSymbol(symbol) : symbol)
    .valueDeclaration;
  const nothingToRead = declared === undefined || ts.getNameOfDeclaration(declared) === site;
  if (nothingToRead) {
    return undefined;
  }
  // A member reached by name, `rules.refuse`, declared by the shorthand `{ refuse }`: read as that shorthand.
  if (ts.isShorthandPropertyAssignment(declared)) {
    return targetOf(walk, declared, seen);
  }
  const mayHoldAnotherValue =
    !ts.hasOnlyExpressionInitializer(declared) ||
    declared.initializer === undefined ||
    ts.isParameter(declared) ||
    ts.isBindingElement(declared) ||
    (ts.isVariableDeclaration(declared) && (ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const) === 0);
  if (mayHoldAnotherValue) {
    return declared;
  }
  const value = withoutCasts(declared.initializer);
  const isAlias = ts.isIdentifier(value) || ts.isPropertyAccessExpression(value);
  // On names that lead back to each other, the repeated name is returned: it has no body.
  return isAlias && !seen.has(declared) ? targetOf(walk, value, new Set([...seen, declared])) : value;
}

/**
 * Whether `node` is in the own sources and not in the engine's folder. A program whose paths map the engine to its
 * source holds the engine among its sources. The callbacks and parameters the engine's bodies call would otherwise be
 * listed by every walk. In a program that holds two copies of the engine, only the copy in `engineFolder` is the
 * engine's.
 */
function isOwn(walk: Walk, node: ts.Node): boolean {
  return walk.sources.has(node.getSourceFile()) && folderOf(node) !== walk.engineFolder;
}

/**
 * Whether `node` is a type, which runs nothing. TypeScript counts an ExpressionWithTypeArguments among the types, but
 * it is also the value a class extends and an instantiation, `make<T>`: it is read.
 */
function isType(node: ts.Node): boolean {
  return ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node);
}

/** The body of `declaration` when it is a function with one. */
function bodyOf(declaration: ts.Node | undefined): ts.Node | undefined {
  return ts.isFunctionLike(declaration) && "body" in declaration ? declaration.body : undefined;
}

/**
 * Visits `body`, reached through the calls `through`, unless it was walked already: a recursive function is walked
 * once.
 */
function walkBody(walk: Walk, body: ts.Node, through: readonly ts.CallExpression[]): void {
  if (!walk.walked.has(body)) {
    walk.walked.add(body);
    visit(walk, body, through);
  }
}

/**
 * Walks the body of the function `site` names, reached through the calls `through`. Lists `site` when what it names is
 * in the own sources and is no function with a body there. A library's function and the engine's are skipped.
 */
function enter(walk: Walk, site: ts.Node, through: readonly ts.CallExpression[]): void {
  const target = targetOf(walk, withoutCasts(site));
  if (target !== undefined && !isOwn(walk, target)) {
    return;
  }
  const body = bodyOf(target);
  if (body === undefined) {
    walk.unfollowed.push(site);
  } else {
    walkBody(walk, body, through);
  }
}

/**
 * Whether `name` only reaches a member of its value that the own sources declare, as `rules` and `nested` do in
 * `rules.nested.accept`. The member's own name is then the use:
 * - `rules.accept` walks `accept`, not the rest of `rules`;
 * - a `let`'s object counts through its member's name (`spare.jam()`);
 * - a member of a library's, `steps.forEach`, uses the whole value.
 */
function reachesOwnMember(walk: Walk, name: ts.Node): boolean {
  const reached = ts.isPropertyAccessExpression(name.parent) && name.parent.name === name ? name.parent : name;
  const access = reached.parent;
  const member =
    ts.isPropertyAccessExpression(access) && access.expression === reached ? targetOf(walk, access.name) : undefined;
  return member !== undefined && isOwn(walk, member);
}

/**
 * Queues what `name` names, to be walked after the calls: a function, a class, or the value a const or a property
 * holds, in the own sources outside the engine. Skipped when `name` reaches an own member only (see reachesOwnMember)
 * or was queued already. A `let`, a parameter, a destructured name and a module imported whole lead to their
 * declaration, which holds no value to read. Unlike enter, it adds no call to `through` and lists nothing.
 */
function noteNamed(walk: Walk, name: ts.Node, through: readonly ts.CallExpression[]): void {
  const value = targetOf(walk, name);
  if (
    !reachesOwnMember(walk, name) &&
    value !== undefined &&
    !walk.walked.has(value) &&
    isOwn(walk, value) &&
    (ts.isFunctionLike(value) || ts.isClassDeclaration(value) || ts.isExpression(value))
  ) {
    walk.walked.add(value);
    walk.namedLater.push({ value, through });
  }
}

/**
 * Walks what `value` holds, reached through the calls `through`: its body when it is a function, the value a name
 * there names, and what its parts hold, up to a call.
 */
function walkHeld(walk: Walk, value: ts.Node, through: readonly ts.CallExpression[]): void {
  const body = bodyOf(value);
  if (body !== undefined) {
    walkBody(walk, body, through);
  } else if (ts.isIdentifier(value) || ts.isShorthandPropertyAssignment(value)) {
    noteNamed(walk, value, through);
  } else if (!ts.isCallOrNewExpression(value) && !isType(value)) {
    value.forEachChild((child) => walkHeld(walk, child, through));
  }
}

/**
 * Whether `node`, a function or a name written inside a walked body, is part of what a local binding holds. That is,
 * it is written in a class, or in the initializer of a variable that declares one name, with no call and no other
 * function between them. It then counts only through the binding's name, and in a binding nothing refers to, never.
 * These count where they are written:
 * - a destructuring;
 * - the calls an initializer runs (`const x = answer.done()`);
 * - a function written as an argument, a returned value or an assignment's right side.
 */
function isHeld(node: ts.Node): boolean {
  const holder = ts.findAncestor(node.parent, (ancestor) =>
    ts.isFunctionLike(ancestor) || ts.isCallOrNewExpression(ancestor)
      ? "quit"
      : (ts.isVariableDeclaration(ancestor) && ts.isIdentifier(ancestor.name)) || ts.isClassDeclaration(ancestor),
  );
  return holder !== undefined;
}

/**
 * Passes `stopAt` every call under `node`, enters each call it does not stop at, and queues what each name there names.
 * Skipped where they are written: a type, a function declaration, and a function or a name a local binding holds (see
 * isHeld). What a binding holds is walked when the walked code names the binding.
 */
function visit(walk: Walk, node: ts.Node, through: readonly ts.CallExpression[]): void {
  const isName = ts.isIdentifier(node) || ts.isShorthandPropertyAssignment(node);
  if (isType(node) || ts.isFunctionDeclaration(node) || ((isName || ts.isFunctionLike(node)) && isHeld(node))) {
    return;
  }
  if (ts.isCallExpression(node) && !walk.stopAt(node, through)) {
    enter(walk, node.expression, [...through, node]);
  }
  if (isName) {
    noteNamed(walk, node, through);
  }
  node.forEachChild((child) => visit(walk, child, through));
}

/**
 * Walks the function `start` is or names, and every function of the own sources outside `engineFolder` that the
 * walked code calls or names, each body once. What a name holds is walked when the walked code uses the name: by a
 * call, or by handing it on, returning, storing, spreading, destructuring or constructing it. `stopAt` gets every call
 * in the walked bodies, with the calls that led to its body, outermost first. A call it returns true for is the
 * check's own and is not followed. Returns what it could not follow to a body in the own sources: `start`, or a
 * call's callee.
 *
 * Limits:
 * - a call is returned when its callee is a field, a method of an interface, an overloaded function, `make()()`,
 *   `fn.bind(this)`, or a `let`, a parameter or a destructured name (see targetOf);
 * - a parameter's default is not read;
 * - a class's field initializers count where the class is written;
 * - no flow is read, so a branch never taken counts.
 */
export function walkCalls(program: Program, engineFolder: string, start: ts.Node, stopAt: StopAt): ts.Node[] {
  const walk: Walk = { ...program, engineFolder, stopAt, walked: new Set(), namedLater: [], unfollowed: [] };
  enter(walk, start, []);
  // A function both named and called is read in the role of its call. A for-of over an array also visits what is
  // pushed while it runs, so the loop takes the names its own walks queue.
  for (const { value, through } of walk.namedLater) {
    walkHeld(walk, value, through);
  }
  return walk.unfollowed;
}

/**
 * The walk of a program's code that checkOutcomes and drawStates share (walkCalls). It reads code in two passes:
 *
 *     function implementation(answer: LatchAnswers) {
 *       settle(answer);                                   // a call: settle is walked now
 *       setTimeout(confirm, 10);                          // a name used as a value: confirm is walked after the calls
 *       const rules = { refuse: () => answer.jammed() };  // deferred until `rules` is named: not walked here
 *       return rules.refuse();                            // `rules.refuse` is called: refuse is walked now
 *     }
 *
 * A name walked after the calls keeps the calls that led to the code that named it (`through`).
 *
 * - own sources (program.ts): the program's files except declaration files and those of packages;
 * - the engine's folder (program.ts, engineFolderOf): its functions are the engine's, never walked;
 * - deferred until named: a function declaration, and the functions and names in the value of a variable or a class,
 *   up to a call or another function (isDeferredUntilNamed). They are walked when the walked code uses the name;
 * - a variable the walk does not read: a `let`, a parameter, a destructured name, a field with no value, a module
 *   imported whole (targetOf says why).
 */
import ts from "typescript";
import { folderOf, type Program } from "./program";

/** Gets every call in the walked bodies; a call it returns true for is the caller's own and is not followed. */
type StopAt = (call: ts.CallExpression, through: readonly ts.CallExpression[]) => boolean;

/** One walk in progress: what every function of this module reads and adds to. */
interface Walk extends Program {
  readonly engineFolder: string;
  readonly stopAt: StopAt;
  /** The function bodies walked, each once. */
  readonly walkedBodies: Set<ts.Node>;
  /** The values queued in namedLater, each once. */
  readonly queuedValues: Set<ts.Node>;
  /** The values the walked code names without calling them, walked after the calls, each with the calls that led to
   * the name. */
  readonly namedLater: Array<{ value: ts.Node; through: readonly ts.CallExpression[] }>;
  /** What the walk could not follow to a body in the own sources, each once: a called `let` is listed both as the
   * call's callee (walkCallee) and as a name (noteNamed). */
  readonly unfollowed: Set<ts.Node>;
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
 * What a site leads to (see targetOf), one of three kinds, each named for what the walk may do with it:
 * - `nothing`: the name a declaration declares, or a name with no declared value;
 * - `code`: what the walk reads as written. A function's or a class's declaration, the value a const, a property or
 *   a field holds (through aliases and casts, see withoutCasts), or the site itself when the checker gives it no
 *   symbol: code written in place, `(() => settle())()`, a call's result, `make()()`, an element access, a member of
 *   an `any` value, or a name the checker cannot resolve. Code may hold no function, as a method's signature holds
 *   no body: walkCallee lists a call of one;
 * - `variable`: a variable the walk does not read.
 *
 *     const rules = { refuse: () => answer.jammed() };   // `rules`, the name declared here, leads to nothing
 *     return rules.refuse();                             // `rules` leads to the object, `refuse` to the arrow: code
 */
type Target =
  | { readonly kind: "nothing" }
  | { readonly kind: "code"; readonly node: ts.Node }
  | { readonly kind: "variable"; readonly node: ts.Node; readonly hasInitializer: boolean };

/**
 * What `site` leads to (see Target). An alias is a value that is another name: `const decide = settle as Decide`,
 * `{ refuse: rules.refuse }` and `{ refuse }`. It is read through to what the last name holds. The value is read from
 * the declaration: an annotation, `const finish: Implementation<R> = () => ...`, hides it from its type. `seen` holds
 * the aliases read so far.
 */
function targetOf(walk: Walk, site: ts.Node, seen: ReadonlySet<ts.Node> = new Set()): Target {
  // `site` written as a shorthand member, `{ play }`: its name names the value the member is given.
  const symbol = ts.isShorthandPropertyAssignment(site)
    ? walk.checker.getShorthandAssignmentValueSymbol(site)
    : walk.checker.getSymbolAtLocation(site);
  // The checker gives a symbol only to a name, and not to every name: a site with none has no declaration to follow.
  if (symbol === undefined) {
    return { kind: "code", node: site };
  }
  // An imported name is an alias of the one its module declares.
  const declared = (symbol.flags & ts.SymbolFlags.Alias ? walk.checker.getAliasedSymbol(symbol) : symbol)
    .valueDeclaration;
  if (declared === undefined || ts.getNameOfDeclaration(declared) === site) {
    return { kind: "nothing" };
  }
  // A member reached by name, `rules.refuse`, declared by the shorthand `{ refuse }`: read as that shorthand.
  if (ts.isShorthandPropertyAssignment(declared)) {
    return targetOf(walk, declared, seen);
  }
  // A function, a class, or a declaration that is an expression: `const make = class Lamp {}` declares `Lamp` inside
  // it, and `host.extra = () => ...` declares `extra` by its left side.
  if (ts.isFunctionLike(declared) || ts.isClassDeclaration(declared) || ts.isExpression(declared)) {
    return { kind: "code", node: declared };
  }
  // A variable the walk does not read: a field with no value or a module imported whole holds no code to read, and
  // a `let`, a parameter or a destructured name may hold another value than its initializer.
  //
  //     let later = () => answer.seen();                   // deferred until named, and `later` does not read it
  //     later = () => answer.done();                       // walked here, where it is written
  //     Promise.resolve().then(later);                     // `later` may hold either function: listed
  //
  // Nothing reads the value such a variable is declared with: a `let`'s is deferred until named, and a parameter's
  // default is not read. So a name of one with an initializer is listed. Without one, the variable holds only what
  // the code assigns or hands to it, read where that is written.
  const hasInitializer = ts.hasOnlyExpressionInitializer(declared) && declared.initializer !== undefined;
  const isVariable =
    !hasInitializer ||
    ts.isParameter(declared) ||
    ts.isBindingElement(declared) ||
    (ts.isVariableDeclaration(declared) && (ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const) === 0);
  if (isVariable) {
    return { kind: "variable", node: declared, hasInitializer };
  }
  const value = withoutCasts(declared.initializer);
  const isAlias = ts.isIdentifier(value) || ts.isPropertyAccessExpression(value);
  // On names that lead back to each other, the repeated name is the value: it has no body.
  return isAlias && !seen.has(declared)
    ? targetOf(walk, value, new Set([...seen, declared]))
    : { kind: "code", node: value };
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
function bodyOf(declaration: ts.Node): ts.Node | undefined {
  return ts.isFunctionLike(declaration) && "body" in declaration ? declaration.body : undefined;
}

/**
 * Visits `body`, reached through the calls `through`, unless it was walked already: a recursive function is walked
 * once.
 */
function walkBody(walk: Walk, body: ts.Node, through: readonly ts.CallExpression[]): void {
  if (!walk.walkedBodies.has(body)) {
    walk.walkedBodies.add(body);
    visit(walk, body, through);
  }
}

/**
 * Walks at once the body of the function `site` is or names (a call's callee, or the walk's start), reached through the
 * calls `through`. Lists `site` when it leads to nothing, or to something in the own sources that is no function with
 * a body: a variable the walk does not read (targetOf) is one. A library's function and the engine's are skipped.
 */
function walkCallee(walk: Walk, site: ts.Node, through: readonly ts.CallExpression[]): void {
  const target = targetOf(walk, withoutCasts(site));
  if (target.kind === "nothing") {
    walk.unfollowed.add(site);
    return;
  }
  if (!isOwn(walk, target.node)) {
    return;
  }
  const body = bodyOf(target.node);
  if (body === undefined) {
    walk.unfollowed.add(site);
  } else {
    walkBody(walk, body, through);
  }
}

/**
 * Whether `name` reaches only a member the own sources declare. The walk then follows that member by its own name, and
 * `name` does not queue the rest of the value. The member is found by its own declaration, so `name` may be a `let`'s.
 *
 *     const rules = { refuse: () => answer.jammed() };
 *     return rules.refuse();                             // `rules` reaches only `refuse`
 *     steps.forEach(settle);                             // `steps` is used whole: forEach is a library's member
 */
function reachesOnlyOwnMember(walk: Walk, name: ts.Node): boolean {
  // `name` may itself be a member, `inner` in `rules.inner.refuse`: the reach then starts from its access.
  const reached = ts.isPropertyAccessExpression(name.parent) && name.parent.name === name ? name.parent : name;
  const access = reached.parent;
  if (!ts.isPropertyAccessExpression(access) || access.expression !== reached) {
    return false;
  }
  const member = targetOf(walk, access.name);
  return member.kind !== "nothing" && isOwn(walk, member.node);
}

/**
 * Notes what `name` leads to (targetOf), in one of three ways:
 * - nothing to note: it leads to nothing, to something outside the own sources (isOwn), or reaches only an own member
 *   (reachesOnlyOwnMember), which the walk follows by its own name;
 * - code: queued once, to be walked after the calls. Unlike walkCallee, it adds no call to `through`;
 * - a variable the walk does not read: `name` is listed when it is of a function's type, has an initializer, and is
 *   not an assignment's left side (targetOf says why).
 */
function noteNamed(walk: Walk, name: ts.Node, through: readonly ts.CallExpression[]): void {
  const target = targetOf(walk, name);
  if (target.kind === "nothing" || !isOwn(walk, target.node) || reachesOnlyOwnMember(walk, name)) {
    return;
  }
  if (target.kind === "code") {
    if (!walk.queuedValues.has(target.node)) {
      walk.queuedValues.add(target.node);
      walk.namedLater.push({ value: target.node, through });
    }
    return;
  }
  //     later = () => answer.done();                       // not listed: an assignment's left side uses no value
  const isAssignedTo =
    ts.isBinaryExpression(name.parent) &&
    name.parent.left === name &&
    name.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  //     tries += 1;                                        // not listed: a number runs no code
  const mayRunUnreadFunction =
    target.hasInitializer && walk.checker.getTypeAtLocation(name).getCallSignatures().length > 0 && !isAssignedTo;
  if (mayRunUnreadFunction) {
    walk.unfollowed.add(name);
  }
}

/**
 * Walks the code in `value`, reached through the calls `through`: its body when it is a function, the value a name
 * there names, and the code of its parts, up to a call.
 */
function walkValue(walk: Walk, value: ts.Node, through: readonly ts.CallExpression[]): void {
  const body = bodyOf(value);
  if (body !== undefined) {
    walkBody(walk, body, through);
  } else if (ts.isIdentifier(value) || ts.isShorthandPropertyAssignment(value)) {
    noteNamed(walk, value, through);
  } else if (!ts.isCallOrNewExpression(value) && !isType(value)) {
    value.forEachChild((child) => walkValue(walk, child, through));
  }
}

/**
 * Whether `node`, a function or a name, is deferred until its binding is named: it stands in the value of a class or
 * of a variable that declares one name, with no call and no other function between. The walked code reaches it by the
 * binding's name: a member it calls by name is walked as the callee, and a name it uses whole queues the value
 * (noteNamed). A `let`'s value is never walked: its name leads to a variable the walk does not read (targetOf).
 *
 *     const rules = { refuse: () => answer.jammed() };   // the arrow is deferred: not walked here
 *     return rules.refuse();                             // `rules.refuse` is called: the arrow is walked now
 *     const done = answer.done();                        // not deferred: the call runs where it is written
 */
function isDeferredUntilNamed(node: ts.Node): boolean {
  for (let ancestor = node.parent; ancestor !== undefined; ancestor = ancestor.parent) {
    // A call or a function between: `node` is read where it is written, with that call or that function's body.
    if (ts.isFunctionLike(ancestor) || ts.isCallOrNewExpression(ancestor)) {
      return false;
    }
    if ((ts.isVariableDeclaration(ancestor) && ts.isIdentifier(ancestor.name)) || ts.isClassDeclaration(ancestor)) {
      return true;
    }
  }
  return false;
}

/**
 * Reads `node` and the code under it, reached through the calls `through`. In this order:
 * - a type or a function declaration runs nothing where it is written: not read here;
 * - a call goes to `stopAt`, and its callee is walked at once (walkCallee) unless `stopAt` returns true for it;
 * - a function or a name in a binding's value is deferred until the binding is named (isDeferredUntilNamed);
 * - any other name: what it leads to is noted for later (noteNamed).
 * The walk then goes into the code under the node. A callee there is noted too; walkBody reads its body only once.
 */
function visit(walk: Walk, node: ts.Node, through: readonly ts.CallExpression[]): void {
  if (isType(node) || ts.isFunctionDeclaration(node)) {
    return;
  }
  if (ts.isCallExpression(node) && !walk.stopAt(node, through)) {
    walkCallee(walk, node.expression, [...through, node]);
  }
  const isName = ts.isIdentifier(node) || ts.isShorthandPropertyAssignment(node);
  if ((isName || ts.isFunctionLike(node)) && isDeferredUntilNamed(node)) {
    //     const rules = { refuse: () => answer.jammed() };   // deferred: not walked here
    //     return rules.refuse();                             // `rules.refuse` is called: refuse is walked now
    return;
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
 * caller's own and is not followed. Returns what it could not follow to a body in the own sources, each once: `start`,
 * a call's callee, or a name it names as a value.
 *
 * Limits:
 * - a call is returned when its callee is a field, a method of an interface, an overloaded function, `make()()`,
 *   `fn.bind(this)`, or a `let`, a parameter or a destructured name (see targetOf), and so is such a name of a
 *   function's type with an initializer that the walked code names as a value (see noteNamed);
 * - a parameter's default is not read;
 * - a class's field initializers count where the class is written;
 * - no flow is read, so a branch never taken counts.
 */
export function walkCalls(program: Program, engineFolder: string, start: ts.Node, stopAt: StopAt): ts.Node[] {
  const walk: Walk = {
    ...program,
    engineFolder,
    stopAt,
    walkedBodies: new Set(),
    queuedValues: new Set(),
    namedLater: [],
    unfollowed: new Set(),
  };
  walkCallee(walk, start, []);
  // A function both named and called is read in the role of its call. A for-of over an array also visits what is
  // pushed while it runs, so the loop takes the names its own walks queue.
  for (const { value, through } of walk.namedLater) {
    walkValue(walk, value, through);
  }
  return [...walk.unfollowed];
}

---
title: State Visibility
description: Understanding and debugging application state through comprehensive visibility features
---

Every instance has a readable string form, every step writes a structured log entry, a state's declared events tell the application what changed, and subscribers see every commit. {% .lead %}

## String Representations

### Defining a String Form

`stringRepr` gives a state the string form of its props:

```typescript
const connectionSignals = { connect: defineSignal<{ url: string }>("connect") };

const connectionState = defineState<{ url: string; attempts: number; lastError: string | null }>()
  .name("connection")
  .signals(connectionSignals)
  .variant("disconnected", { initial: true })
  .variant("connecting")
  .variant("connected")
  .stringRepr((s) => (s.lastError === null ? `${s.url} (attempts: ${s.attempts})` : `${s.url} - ${s.lastError}`))
  .events({
    /** The connection is up. */
    connected: (before, after) => (isIn(after, "connected") && !isIn(before, "connected") ? { url: after.url } : undefined),
    /** Another attempt started; `attempts` counts them. */
    // before and after are undefined where the node held no instance of the state.
    attempt: (before, after) =>
      after !== undefined && after.attempts > (before?.attempts ?? 0) ? { attempts: after.attempts } : undefined,
  })
  .build();

defineFlow(connectionState.disconnected, {
  signals: { connect: (s, { url }) => connectionState.connecting({ ...s, url, attempts: s.attempts + 1 }) },
});

String(connectionState.connecting({ url: "wss://api.example.com", attempts: 2, lastError: null }));
// "connection.connecting(wss://api.example.com (attempts: 2))"
```

An instance prints as `<state>.<variant>(<string form>)`, its variant as `<state>.<variant>` (`String(stateVar(instance))`), a message as `<name>{<payload>}`, and a background handler's answer as `<handler id>:<outcome>{<data>}`, or `<handler id>:<outcome>` when its outcome carries no data.

### The Default Serializer

Without `stringRepr`, the props print through `serializeDebug`, which keeps them short:

- props as `key=value`, separated by spaces, and a chain of single-key objects as one dotted key (`meta.source.id=7`);
- strings longer than 25 characters cut with `…`, and quoted with `'` when they hold a space or a bracket;
- arrays of more than 10 items as the first 10 and `…+N`, and data nested deeper than 3 levels as `{...}`;
- `T`, `F`, `N` and `U` for true, false, null and undefined;
- a `Box` as `Box(<displayName>#<n>)`, a nested state by its own string form, an `Items` as `Items(<size>){<key>=<instance> ...}`, a `Map` or a `Set` by its entries, an `Error` as `<name>(<message>)`, and any other class instance as `{<ClassName>}`.

```typescript
const dataState = defineState<{ title: string; items: number[]; meta: { source: { id: number } }; done: boolean }>()
  .name("data")
  .variant("loaded", { initial: true })
  .build();

String(
  dataState.loaded({
    title: "a title longer than twenty-five characters",
    items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    meta: { source: { id: 7 } },
    done: true,
  }),
);
// "data.loaded(title='a title longer than twent…' items=[1 2 3 4 5 6 7 8 9 10 …+2] meta.source.id=7 done=T)"
```

## Log Entries

### Entry Structure

Each step delivers a log entry to the flow's log handlers once its send returns:

```typescript {% shorthand=true %}
interface StateFlowLogEntry {
  flowName: string; // the target's Symbol.toStringTag, or its constructor's name
  signal: string; // the message's string form
  messageKind: MessageKind; // "signal", "fact", "outcome" (a background handler's answer) or "release"
  message: string; // "[SF/<flow>] <message> - <result>"
  startTime: number;
  isAsync: boolean; // true on the end entry of a transition whose work was asynchronous
  duration?: number; // set with isAsync
  dispatchOrder?: number; // the order in which steps started, shared by every flow on the page
  transition?: "temp" | "final" | "failed"; // on the entries of a declared transition
  aborted?: string[]; // on an accepted abort's entry: the paths of the nodes whose transitions it aborted
  finalStates: Record<string, string>; // every top-level state after the step
  stateChanges: Array<{ stateName: string; oldState: string; newState: string }>;
  handlerResults: Array<{
    type: "enter" | "exit" | "update" | "commit" | "transition" | "call";
    handlerName: string; // a declared handler's id, "<state>.<variant>.<name>"
    stateName: string; // the node's path
    result: string;
  }>;
  events: Array<{ event: string; stateName: string; error?: string }>; // the events this entry's delivery point decided
  finalResult: string; // the result's string form
  finalResultData?: {
    kind: string; // the ResultKind's name: "OK", "Ignored", "Rejected", "InTransition" or "Error"
    message: string | null; // an Ignored or Rejected result's message; null when it has none
    code: string | null; // the result's code (Result.code); null when it has none
    errors: Array<{ name: string; message: string }>; // an Error result's errors, at least one; none for any other kind
  };
  groupLabel?: string; // set under a labeled lock
  dispatchContext?: string; // set by a dispatch-context provider, under a labeled lock
}
```

### Reading an Entry

- **One entry per step.** A send writes one, its failed step included, and a background handler's answer writes one for the step it makes (`messageKind` `outcome`). A declared transition writes one for its temp step (`transition: "temp"`, `finalResult` `InTransition`), also when the temp changes nothing, and one for its end (`"final"` or `"failed"`). An accepted abort writes one with `aborted` set. A muted send (`send(signal, { mute: true })`) writes none, nor does a transition it declares; with `{ mute: "ignored" }` a send writes none only when its result is Ignored.
- **State changes.** One per node that changed, named by its path (`media`, `media.transport`, `media.producers[cam]`), with `(none)` on the side where a nested position is empty. A step that commits shows what committed, outcomes folded in; a refused step shows what it attempted.
- **Handler results.** An enter, exit, update or call handler's outcome, as any result prints, `OK: <outcome>` or `Rejected: <outcome>: <string form>` (the string form of its data where the outcome declares one), or the error it threw, named by the handler's id. A `commit` result is a commit handler's, or the error a commit delegate threw, named by the handler that answered it. A `transition` result, in the entry that ends a transition, is what the work settled to: its outcome, `unsettled at timeout`, `unsettled at failure`, or, in an abort's entry, `dropped after abort: <result>`. A work that settles after an abort's entry was written goes to `console.error`; after a timeout, a failure or `disposeFlow`, it is dropped.
- **Events.** The events the entry's delivery point decided, by id and by the node's path; one whose builder threw carries `error`. A step made with no lock held is a delivery point, and so are a transition's temp step and the step that ends it; a lock's release that decided events writes an entry of its own, whose `messageKind` and `signal` are `release`, unless only muted sends committed under the lock since the last delivery point.
- **Order.** `dispatchOrder` is the order in which steps started, not the order of their commits: a handler's send to another target starts after the outer step and commits before it. Entries are delivered in the order they finish.

`finalResult` starts with the kind for `OK`, `Ignored`, `Rejected` and `InTransition` (`"Rejected: <message>"`); an Error prints its error, which starts with the error's name (`"TypeError: ..."`), not with its kind. A program reads `finalResultData` instead of parsing that text: `kind` is the result's kind, `message` is what an Ignored or Rejected result carries, and `errors` lists an Error result's errors, at least one, by `name` and `message` (a missing name reads `"Error"`, a missing message `""`). Two Errors that merged are listed flat, in merge order; any other error, an `AggregateError` a handler threw included, is one item. `code` is the result's code, `null` where it has none, so a program reads a code without parsing a message (see [Error Types](/docs/api-reference#error-types)). A muted send writes no entry, so no data, and an entry has no `finalResultData` when reading an error's name or message threw while it was built; its text is unaffected. The field is optional in the type because an entry built by hand or recorded by an older build has none; every other entry the engine delivers has it.

### Log Handlers

A flow's log handlers come from its config; without any, `consoleLogHandler` prints each entry. `addGlobalLogHandler` adds a handler that gets every flow's entries, and returns its remover:

```typescript
const reportFailures: StateFlowLogHandler = (entry) => {
  const kind = entry.finalResultData?.kind;
  if (kind === "Rejected" || kind === "Error") {
    errorReporter.report(entry.message, { signal: entry.signal, states: entry.finalStates });
  }
};

applyFlow(app, [connectionState], () => {}, { logHandlers: [consoleLogHandler, reportFailures] });

const recorded: StateFlowLogEntry[] = [];
const removeRecorder = addGlobalLogHandler((entry) => recorded.push(entry));
```

An entry names each declared handler that ran by its id, with the outcome it answered:

```typescript
const lampSignals = { switchOn: defineSignal("switchOn") };

const lamp = defineState<{ watts: number }>()
  .name("lamp")
  .signals(lampSignals)
  .variant("off", { initial: true })
  .variant("on")
  .build();

defineFlow(lamp.off, { signals: { switchOn: (s) => lamp.on(s) } });
const lampOn = defineFlow(lamp.on, {
  handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok(), burntOut: rejected() } } },
});

const entries: StateFlowLogEntry[] = [];
const desk = { lamp: { watts: 60 } };
applyFlow(desk, [lamp], (sm) => sm.implement(lampOn.light, (_args, { answer }) => answer.burntOut()), {
  logHandlers: [(entry) => entries.push(entry)],
});

{
  await using send = await lock(desk);
  send(lampSignals.switchOn());
}
await new Promise((resolve) => setTimeout(resolve, 0)); // entries are delivered after the send returns
entries[0].handlerResults;
// [{ type: "enter", handlerName: "lamp.on.light", stateName: "lamp", result: "Rejected: burntOut" }]
entries[0].finalResult; // "Rejected: burntOut"
```

The console handler is silent under vitest; `setConsoleLogSilenced(false)` turns it on, and `null` restores the default. Its output for one entry:

```
[SF/Object] switchOn{} - Rejected: burntOut
  State: lamp.off(watts=60) => lamp.on(watts=60)
  	enter lamp.on.light() => Rejected: burntOut
  
  Final States:
  	lamp: lamp.off(watts=60)
```

Under a labeled lock, `lock(target, "play request")`, the entries of the critical section are held until the lock is released and then printed under one console group, each with `groupLabel` set. `setGlobalDispatchContextProvider(fn)` adds `fn()`, taken when such a lock is asked for, to those entries as `dispatchContext`.

## Following Changes

Two ways to follow a flow from application code, each told after the commit and on later turns of the flow's timers; a throw from one is reported without touching the commit. `settled(target)` resolves once every delivery set so far has run.

### Declared Events

A state declares its events with `.events()`, as `connectionState` above does. A builder gets a node as the last delivery point found it and as this one finds it, each undefined where the node held no instance of the state, and returns the payload, or undefined for none. A nested state's builder runs once per node that changed, so an `Items` tells one event per item; a top-level state's runs at every delivery point that found anything changed, and reads other top-level states through `ctx.read(name)`, which gives `{ before, after }`.

The delivery points: a commit made while no lock is held or being taken, at once after it; under a lock, a declared transition's temp step, as its wait starts, and the step that ends it, as it commits, so the application sees the temporary variant while the work runs and where the work ended; and a lock's release, for every other commit made while the lock was held or being taken. Each compares the states of the last delivery point with the committed ones, so a node changed twice under one lock tells once.

`listen(target, state.events.<name>, listener)` gets each payload, with the node's path and its key, and returns a Disposable:

```typescript
class Client {
  /** applyFlow puts each new instance of the connection here. */
  connection: InstanceOf<typeof connectionState> = connectionState.disconnected({ url: "", attempts: 0, lastError: null });

  constructor() {
    applyFlow(this, [connectionState], () => {});
  }

  async connect(url: string): Promise<void> {
    await using send = await lock(this);
    send(connectionSignals.connect({ url }));
  }
}

const client = new Client();
const attempts: number[] = [];
using onAttempt = listen(client, connectionState.events.attempt, ({ attempts: n }) => attempts.push(n));

await client.connect("wss://api.example.com");
await settled(client);
attempts; // [1]
```

A nested state's events are heard the same way, each with the path of the node that told it:

```typescript
const cam = defineState<{ id: string }>()
  .name("cam")
  .variant("off", { initial: true })
  .variant("live")
  .events({ live: (before, after) => (isIn(after, "live") && !isIn(before, "live") ? { id: after.id } : undefined) })
  .build();

const rackSignals = { goLive: defineSignal<{ id: string }>("goLive") };

const rack = defineState<{ cams: Items<typeof cam> }>()
  .name("rack")
  .signals(rackSignals)
  .holds({ cams: cam })
  .variant("up", { initial: true })
  .build();

defineFlow(rack.up, { signals: { goLive: (r, { id }) => ({ cams: r.cams.with(cam.live({ id })) }) } });

const site = { rack: { cams: cam.items({ key: (c) => c.id }) } };
applyFlow(site, [rack], () => {});

const wentLive: string[] = [];
using onLive = listen(site, cam.events.live, (_payload, { path }) => wentLive.push(path));
{
  await using send = await lock(site);
  send(rackSignals.goLive({ id: "front" }));
}
await settled(site);
wentLive; // ["rack.cams[front]"]
```

A throw from a builder is listed in the entry and delivers nothing; a throw from a listener goes to `console.error`.

### Subscribers to Every Change

`subscribeFlow` delivers a `FlowChange` for every node that changed in each commit, each top-level state and then the nested nodes inside it, with the instances before and after, the message's string form and the entry's `dispatchOrder`. It serves a UI binding that must see each commit, where an event tells the changes of a whole lock at its release. A subscriber has no way to send or to change anything:

```typescript
using debug = subscribeFlow(app, (change) => {
  const where = change.path ?? change.stateName;
  console.log(`${where}: ${change.prevVariant} -> ${change.nextVariant} (${change.signal})`);
});
```

## Recording a Session

`addFlowTap` is for tools that record a flow or stand in from a target's first send; application code follows a flow with events and subscribers. Unlike them, a tap is told inside the step, before it commits and at its end, of the flow of every target on the page:

```typescript
const recording: string[] = [];
const removeTap = addFlowTap({
  dispatched: (target, signal) => {
    if (target === app) {
      recording.push(`message ${String(signal)}`);
    }
  },
  handled: (target, kind, call, result) => {
    if (target === app) {
      recording.push(`${kind} ${call.name} ${ResultKind[result.kind]} ${result.outcomeName ?? ""}`);
    }
  },
  ended: (target, step) => {
    if (target === app) {
      recording.push(`ended ${String(step.signal)} ${ResultKind[step.result.kind]}`);
    }
  },
});
```

`dispatched` is told of each message before its rows run, a muted one, one the rows refuse or ignore, and a background handler's answer included. `handled` is told of each exit, update, enter, call or transition handler's result, with the node's path in `call.name`, the declared outcome in `result.outcomeName` and the data a refusal carries in `result.data`, which a recording keeps so that a replay can answer the same outcome again; a transition handler's when its work settles, and a late answer after the transition's end committed. A commit handler is not told, nor a background handler, whose answer comes to `dispatched`. `ended` is told once for each log entry a step writes, a muted one's too, refused steps included, once the step and its commit handlers ran, with what it committed, the events it decided and the works a transition's end or an accepted abort left unsettled. A tap cannot send to the target or dispose it while it is told, as a handler cannot, and a throw from it goes to `console.error` without stopping the step. `removeTap()` stops it. See [addFlowTap](/docs/api-reference#add-flow-tap).

The tools build on it: `recordSessions()` records every flow of the page as text, and `replay(record, definitions, build)` runs a record again on an object `build` makes, answering each declared handler from the record, and lists every difference from the recorded session. A background handler started by a send made inside `build` is not answered from the record. See [recordSessions and replay](/docs/api-reference#record-sessions-replay-print-states-and-parse-print).

## Runtime Introspection

`isState(value)` tells an instance from any other value, `stateVar(instance)` gives its variant, and `isIn(instance, "a", "b")` whether it is in one of the named variants:

```typescript
function currentStates(target: Record<string, unknown>): Record<string, string> {
  const states: Record<string, string> = {};
  for (const [key, value] of Object.entries(target)) {
    if (isState(value)) {
      states[key] = String(value);
    }
  }
  return states;
}
```

What a flow is made of is listed as plain data: `listStates` gives the states, variants, marks, messages, rows, declared handlers with their outcomes, events and nested states of the definitions you name, and `listHandlers` gives the declared handlers of a target and what runs for each. See [listStates, listHandlers and declaredTree](/docs/api-reference#list-states-list-handlers-and-declared-tree). The tools draw the same model as a diagram (`drawStates`) and as a report of one fact per line (`flowReport`).

The running version is on the global object: `globalThis.__STATE_FLOW__.version`.

A log handler can keep a history of results:

```typescript
class SignalHistory {
  readonly entries: Array<{ signal: string; order: number | undefined; result: string }> = [];

  readonly handler: StateFlowLogHandler = (entry) => {
    this.entries.push({ signal: entry.signal, order: entry.dispatchOrder, result: entry.finalResult });
    if (this.entries.length > 100) {
      this.entries.shift();
    }
  };

  find(pattern: RegExp) {
    return this.entries.filter((entry) => pattern.test(entry.signal));
  }
}
```

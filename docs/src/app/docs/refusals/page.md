---
title: Refusals
description: What a refusal does at each moment, and where its data goes
---

A refusal says no: a row that rejects a message, a handler that answers a rejected outcome or throws, the world that
does not answer in time. What it does depends on where it happens, and where the target goes after it is always the
rows' decision, never the handler's. {% .lead %}

| Where | What a rejected outcome does | What a throw does |
|---|---|---|
| a row | `StateResult.rejected(message)` refuses the step; no handler runs | the step's Error |
| an `enter`, `update`, `exit` or `call` handler | refuses the step: nothing commits, or the failed its row named | the same, as an Error |
| a `transition` handler | ends the transition at its failed | the same, as an Error |
| a `background` handler | a step of its own, which its row decides | no step runs and the node stays; the record is `error` |
| a `commit` handler | cannot declare one | logged; the step stands |

An answer that no answer factory of the handler made, another handler's outcome included, counts as a throw at every
moment (SF053), whether an implementation or a stand-in gave it.

## A Row Refuses

A row refuses with `StateResult.rejected(message)`: nothing commits, no handler runs, and the result is Rejected with
the message. Every row a message reaches runs on the same snapshot, so one refusal refuses the whole step.

```typescript
const printerSignals = { print: defineSignal<{ pages: number }>("print") };

const printer = defineState<{ pages: number; jammedAt: number | null; reason: string | null }>()
  .name("printer")
  .signals(printerSignals)
  .variant("idle", { initial: true })
  .variant("printing")
  .variant("jammed")
  .build();

/** What a jam carries: the sheet it jammed at. */
type Jam = { sheet: number };

const printerPrinting = defineFlow(printer.printing, {
  handlers: {
    feed: {
      on: "enter",
      args: (p) => ({ pages: p.pages }),
      outcomes: { fed: ok(), jammed: rejected<Jam>() },
    },
  },
});

defineFlow(printer.idle, {
  signals: {
    // printing's enter handler may refuse the step; the row names where the printer goes then.
    print: (p, { pages }) =>
      pages <= 0
        ? StateResult.rejected("nothing to print")
        : StateResult.ok(printer.printing({ ...p, pages }), printer.jammed({ ...p, pages })),
  },
});
```

## A Handler Refuses Its Step

An `enter`, `update`, `exit` or `call` handler runs inside the step, before the commit. Its rejected outcome, or its
throw, refuses the step: the other handlers of its moment still run, no handler of a later moment runs (exits,
updates, enters and calls run in that order), and the step's
AbortSignal aborts, so the handlers that made something release it. Without a failed, nothing commits and the result
is the refusal. With one, `StateResult.ok(next, failed)`, the node goes to its failed in the same send, and the failed
variant's `failure` row gets what led there: the kind (`rejected` here), the refusal's message, the id of its handler,
the outcome's name and its data.

```typescript
defineFlow(printer.jammed, {
  // The failure's data is typed loosely, since any refusal may lead here; the row tells it by the outcome's name and
  // casts it to the type the declaration names.
  failure: (p, { reason, outcome, data }) => ({
    ...p,
    reason: reason ?? null,
    jammedAt: outcome === "jammed" ? (data as Jam).sheet : null,
  }),
});

const office = { printer: { pages: 0, jammedAt: null, reason: null } };
applyFlow(office, [printer], (sm) => {
  sm.implement(printerPrinting.feed, ({ pages }, { answer }) => answer.jammed({ sheet: Math.min(pages, 3) }));
});

// The results are read with the printer's state, once the lock is let go.
let nothing: Result | undefined;
let jam: Result | undefined;
{
  await using send = await lock(office);
  nothing = send(printerSignals.print({ pages: 0 }));
  jam = send(printerSignals.print({ pages: 5 }));
}
nothing.message; // "nothing to print"
jam.message; // "jammed"
jam.outcomeName; // "jammed"
String(stateVar(office.printer)); // "printer.jammed"
office.printer.jammedAt; // 3
```

The rules of the step into failed:

- **It always commits.** Its own handlers cannot stop it: when they refuse, failed commits anyway, and the result is
  an Error.
- **Nothing is rolled back.** It starts from the instances before the message, as the refused step did, and calls the
  handlers of the nodes it changes, so a handler the refused step ran for a change the failed makes too runs again.
  What an exit does at once must bear a second call, and a release that must happen once goes in a commit delegate or
  a `DisposableBox` (see [Releases After the Commit](/docs/state-consistency#releases-after-the-commit)).
- **The failed is checked first.** It is an instance of the row's own state, holds no transitional variant and enters
  no asynchronous one, or the dispatch is an Error before any handler runs.

## A Transition Handler Refuses

A transition's work runs with the lock held, after its temp committed. The first rejected outcome or throw of its
handlers ends the transition at once at its failed, whatever the others answer; their signal aborts with a
`TransitionAborted` of kind `failed`, and `done()` resolves to the refusal. The failed's `failure` row gets the
outcome's name and data as a step's refusal gives them, kind `error` for a throw, and kind `timeout` when a handler
outlasts its bound (see [Timed Out](#timed-out)).

```typescript
import { dummies, TestClock } from "@state-flow/tools";

const reportSignals = { submit: defineSignal("submit") };

const report = defineState<{ retryable: boolean | null; reason: string | null }>()
  .name("report")
  .signals(reportSignals)
  .variant("draft", { initial: true })
  .variant("submitting", { transitional: true })
  .variant("submitted", { async: true })
  .variant("unsent")
  .build();

defineFlow(report.draft, {
  signals: {
    submit: (r) =>
      StateResult.transition(report.submitted(r), report.submitting(r), report.unsent(r), { timeoutMs: 1000 }),
  },
});
/** What the server's refusal carries: its HTTP status. */
type Refusal = { status: number };

const reportSubmitted = defineFlow(report.submitted, {
  handlers: {
    upload: {
      on: "transition",
      args: () => ({}),
      outcomes: { stored: ok(), refused: rejected<Refusal>() },
    },
  },
});
defineFlow(report.unsent, {
  // A row decides from the data and the kind, never from the reason's text.
  failure: (r, { kind, reason, outcome, data }) => ({
    retryable: kind === "timeout" || (outcome === "refused" && (data as Refusal).status >= 500),
    reason: reason ?? null,
  }),
});

/** A report on `clock`, whose upload is `upload`. */
function newReport(clock: TestClock, upload: Implementation<typeof reportSubmitted.upload>) {
  const target = { report: { retryable: null, reason: null } };
  applyFlow(target, [report], (sm) => sm.implement(reportSubmitted.upload, upload), { timers: clock });
  return target;
}

// The tools' clock: send() takes the target's lock, sends, and resolves to the result once the send's end and the
// deliveries after it have run; advance() moves its timers.
const clock = new TestClock();

const refusedReport = newReport(clock, async (_args, { answer }) => answer.refused({ status: 503 }));
const refusedEnd = await clock.send(refusedReport, reportSignals.submit());
ResultKind[refusedEnd.kind]; // "Rejected"
refusedEnd.message; // "refused"
refusedReport.report.retryable; // true

const thrownReport = newReport(clock, async () => {
  throw new Error("no network");
});
const thrownEnd = await clock.send(thrownReport, reportSignals.submit());
ResultKind[thrownEnd.kind]; // "Error"
thrownReport.report.reason; // "no network"

// The world never answers: the timeout ends the transition when the clock reaches it.
const silentReport = newReport(clock, (_args, { signal }) => new Promise((_resolve, reject) => {
  signal.addEventListener("abort", () => reject(signal.reason));
}));
const silentEnd = clock.send(silentReport, reportSignals.submit());
await clock.advance(1000);
((await silentEnd).error as TransitionAborted).kind; // "timeout"
silentReport.report.retryable; // true
```

## A Background Handler Refuses

A background handler runs with the lock free, and its answer is a message of its own, decided by the outcome's row as
a signal's row decides. A rejected outcome is no exception: it refuses nothing by itself, and its row says what it
means: the node may go back, fail, try again or stay. A rejected outcome or one that carries data must have a row,
since only a row can say what a refusal means for the state or put data into props; the type of `defineFlow` asks for
it. Its record stays in `outcomesOf`, while an outcome that refuses a step or a transition also gives the refused
result its message.

```typescript
type Conn = { [Symbol.dispose](): void };

const linkSignals = { open: defineSignal("open"), close: defineSignal("close") };

const link = defineState<{ conn: DisposableBox<Conn> | null; reason: string | null }>()
  .name("link")
  .signals(linkSignals)
  .variant("closed", { initial: true })
  .variant("opening")
  .variant("open")
  .build();

defineFlow(link.closed, { signals: { open: (l) => link.opening({ ...l, reason: null }) } });
const linkOpening = defineFlow(link.opening, {
  signals: { close: (l) => link.closed(l) },
  handlers: {
    // Each outcome is a step of its own, which its row decides.
    connect: {
      on: "background",
      args: () => ({}),
      outcomes: {
        connected: ok<{ conn: DisposableBox<Conn> }>().row((l, { conn }) => link.open({ ...l, conn })),
        refused: rejected<{ status: number }>().row((l, { status }) =>
          link.closed({ ...l, reason: `the server answered ${status}` }),
        ),
        slow: timedOut(5000).row((l) => link.closed({ ...l, reason: "the server did not answer" })),
      },
    },
  },
});
defineFlow(link.open, { signals: { close: (l) => link.closed({ ...l, conn: null }) } });

const { connect } = linkOpening;

/** A link on `clock` with no real handler: the test's dummies answer for connect. */
function newLink(clock: TestClock): { link: InstanceOf<typeof link> } {
  const target = { link: link.closed({ conn: null, reason: null }) };
  applyFlow(target, [link], () => {}, { timers: clock });
  return target;
}

const refusing = newLink(clock);
using refusingWorld = dummies(refusing);
refusingWorld.answer(connect, (_args, answer) => answer.refused({ status: 503 }));
const refusedOpen = await clock.send(refusing, linkSignals.open());
refusedOpen.outcomesOf(connect).map(({ kind, name }) => `${kind} ${name}`); // ["rejected refused"]
ResultKind[refusedOpen.kind]; // "OK"
refusing.link.reason; // "the server answered 503"
```

The send that opened the link is OK: its step committed, and so did the step of the refusal, which its row decided.
The record of the refusal is on the result its `done()` resolves to.

## A Throw

A throw is no outcome, so no row takes it unless a background handler declares `threw()` (see
[Declared handlers](/docs/api-reference#declared-handlers)), and what it does follows the moment:

- **Inside a step** (`enter`, `update`, `exit`, `call`, an arguments builder): the step is refused as by a rejected
  outcome, and the result is an Error; the failed's `failure` row gets kind `error`, with the Error.
- **A transition handler's**: the transition ends at its failed, as the report above shows.
- **A commit handler's**: logged as its result; the step it follows committed already.
- **A background handler's**: answered by its `threw()` when it declares one (see
  [Declared handlers](/docs/api-reference#declared-handlers)); otherwise no step runs and the node stays where it is; the
  `done()` of the send that started it gets a record of kind `error`, whose data is what was thrown. Something else
  must move the node: a signal, a fact, or leaving the variant.

```typescript
const throwing = newLink(clock);
using throwingWorld = dummies(throwing);
throwingWorld.answer(connect, () => {
  throw new Error("no network");
});
const thrownOpen = await clock.send(throwing, linkSignals.open());
thrownOpen.outcomesOf(connect).map(({ kind }) => kind); // ["error"]
String(stateVar(throwing.link)); // "link.opening"
```

A record of kind `error` is the engine's, as is one of kind `dropped`: a declaration may name an outcome `error`, and
`record.kind === "error"` tells them apart. An enter, update, exit or call handler that returns a promise, and a
transition handler that returns none, are errors of that moment too.

## Dropped

A background handler's answer is taken only while its node is in the variant with the arguments it started with. A
step that leaves the variant at the node, or changes its arguments before it answered, ends it unanswered: its signal
aborts with a `TransitionAborted` of kind `dropped`, the send that started it gets a record of kind `dropped` whose
reason says why, and a late answer is dropped, its `DisposableBox`es disposed. When the arguments changed, the handler
starts again on the new ones; the reason and the code, SF096 for leaving and SF101 for new arguments, tell the two
apart. `disposeFlow` ends it too: the record is `dropped`, and its signal aborts with kind `disposed`.

```typescript
const dropping = newLink(clock);
using droppingWorld = dummies(dropping); // connect's call stays open
// The result is read with the link's state, once the lock is let go.
let dropOpen: Result | undefined;
{
  await using send = await lock(dropping);
  dropOpen = send(linkSignals.open());
  send(linkSignals.close());
}
(await dropOpen.done()).outcomesOf(connect).map(({ kind }) => kind); // ["dropped"]
String(stateVar(dropping.link)); // "link.closed"
```

## Timed Out

- **A transition** ends at its failed when a handler of its work outlasts its bound, and the work's signal aborts with
  kind `timeout`; the bound, and what the result and the `failure` row get, are in
  [Declared handlers](/docs/api-reference#declared-handlers).
- **A background handler** declares `timedOut(ms)` among its outcomes, and `ms` takes what a transition's `timeoutMs`
  takes (SF076). When it has not answered within `ms` of its start, the engine answers that outcome for it, of kind
  rejected with no data, and its row decides as for any outcome; the handler's signal aborts with kind `timeout`, and
  what it answers later is dropped.

```typescript
const silent = newLink(clock);
using silentWorld = dummies(silent); // connect's call stays open
const slowOpen = clock.send(silent, linkSignals.open());
await clock.advance(5000);
(await slowOpen).outcomesOf(connect).map(({ name }) => name); // ["slow"]
silent.link.reason; // "the server did not answer"
```

## Aborted

An abort is a message that a pending transition's temporary variant takes, sent by the lock's holder as
`send(signal, { abort: true })`, which does not queue behind the transition, or by any other caller as
`dispatch(target, signal, { abort: true })`, which skips the lock. Its row
decides where the node goes, and the aborted transition's `done()` resolves to Rejected `aborted by <signal>`. Its
work's signal aborts with a `TransitionAborted` of kind `aborted`. An abort whose rows change nothing is Rejected, and
the transition continues. See [Aborting a transition](/docs/api-reference#aborting-a-transition).

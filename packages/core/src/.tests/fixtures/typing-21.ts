// A compile fixture for typing.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no other
// line may. The comment above a marked line says why it must fail. It holds the declared exit, update, enter and
// commit handlers.
import {
  type Answers,
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  type FailureData,
  ignored,
  ok,
  type Result,
  rejected,
  type StateManager,
} from "../..";

declare const sm: StateManager;
declare const result: Result;

const signals = { toggle: defineSignal("toggle") };

export const lamp = defineState<{ level: number; label: string }>()
  .name("lamp")
  .signals(signals)
  .variant("off", {
    initial: true,
    handlers: {
      release: {
        on: "exit",
        args: (l) => ({ level: l.level }),
        outcomes: { released: ok(), stuck: rejected<{ why: string }>() },
      },
    },
  })
  .variant("on", {
    handlers: {
      light: {
        on: "enter",
        args: (l) => ({ level: l.level }),
        outcomes: { lit: ok<{ watts: number }>(), dark: ignored(), blown: rejected<{ code: number }>() },
      },
      follow: { on: "update", args: (l) => ({ label: l.label }), outcomes: { followed: ok() } },
      announce: { on: "commit", args: (l) => ({ label: l.label }), outcomes: { announced: ok(), quiet: ignored() } },
    },
  })
  .build();

declare const dark: ReturnType<Answers<typeof lamp.on.handlers.light>["dark"]>;

// The arguments are the builder's, and an enter or update handler gets the step's signal.
sm.addHandler(lamp.on.handlers.light, ({ level }, { answer, signal }) =>
  signal.aborted ? answer.dark() : answer.lit({ watts: level }),
);
// An outcome without data takes a reason, a string.
sm.addHandler(lamp.on.handlers.follow, ({ label }, { answer }) => answer.followed(`following ${label}`));
// The builder makes no such argument.
sm.addHandler(lamp.on.handlers.follow, ({ level }, { answer }) => answer.followed(String(level))); // EXPECT ERROR
// An enter, update or exit handler answers at once: a promise does not compile.
sm.addHandler(lamp.on.handlers.light, async (_args, { answer }) => answer.dark()); // EXPECT ERROR
// A commit handler may return a promise, which the engine does not await.
sm.addHandler(lamp.on.handlers.announce, async (_args, { answer }) => answer.quiet());
// An exit handler gets no signal.
sm.addHandler(lamp.off.handlers.release, (_args, { signal }) => signal as never); // EXPECT ERROR
// A commit handler gets no signal either.
sm.addHandler(lamp.on.handlers.announce, (_args, { signal }) => signal as never); // EXPECT ERROR
// Another handler's outcome is not this one's.
sm.addHandler(lamp.on.handlers.follow, () => dark); // EXPECT ERROR
// A refusal's data is of the declared type.
sm.addHandler(lamp.off.handlers.release, (_args, { answer }) => answer.stuck({ why: 1 })); // EXPECT ERROR
// A commit delegate keeps the outcome's type.
sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => answer.dark().onCommit(() => {}));
// A commit handler's outcome carries no commit delegate: its step has committed already.
sm.addHandler(lamp.on.handlers.announce, (_args, { answer }) => answer.quiet().onCommit(() => {})); // EXPECT ERROR

const p = defineState<{ n: number }>().name("probe");
// An exit handler declares no ok outcome with data: the node it leaves holds no instance to fold it into.
p.variant("a", { handlers: { h: { on: "exit", args: () => ({}), outcomes: { o: ok<{ n: 1 }>() } } } }); // EXPECT ERROR
// A commit handler declares no data.
p.variant("b", { handlers: { h: { on: "commit", args: () => ({}), outcomes: { o: ok<{ n: 1 }>() } } } }); // EXPECT ERROR
// A commit handler declares no refusal: it runs after the commit and cannot refuse it.
p.variant("c", { handlers: { h: { on: "commit", args: () => ({}), outcomes: { o: rejected() } } } }); // EXPECT ERROR

// The row of an enter or update outcome with data folds it, typed by the outcome's data.
defineFlow(lamp.on, {}, { lit: (l, { watts }) => ({ ...l, level: watts }) });
// The row of lit is missing.
defineFlow(lamp.on, {}, {}); // EXPECT ERROR
// The rows are required while an outcome folds.
defineFlow(lamp.on, {}); // EXPECT ERROR
// A row takes the outcome's data as declared.
defineFlow(lamp.on, {}, { lit: (l, { volts }: { volts: number }) => ({ ...l, level: volts }) }); // EXPECT ERROR
// A variant whose outcomes carry no data needs no row.
defineFlow(lamp.off, { toggle: (l) => lamp.on(l) });

// A send's records are typed by the declaration.
const [lit] = result.outcomesOf(lamp.on.handlers.light);
if (lit?.name === "lit") {
  const watts: number = lit.data.watts;
  void watts;
}
if (lit?.name === "blown") {
  const watts: number = lit.data.watts; // EXPECT ERROR
  void watts;
}
// A commit handler's outcome is logged, never recorded in a send's result.
result.outcomesOf(lamp.on.handlers.announce); // EXPECT ERROR

// FAILURE names the declared outcome that refused.
export const named = (failure: FailureData): string | undefined => failure.outcome;

// A fact may not share its name with a signal of its state, in either order: a variant keeps the reducers of both in
// one record by name.
const close = defineSignal("close");
const closed = defineFact("close");
defineState().name("door").signals({ close }).facts({ close: closed }); // EXPECT ERROR
defineState().name("door").facts({ close: closed }).signals({ close }); // EXPECT ERROR

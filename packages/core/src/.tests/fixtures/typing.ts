// A compile fixture for typing.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no
// other line may. The comment above a marked line says why it must fail. It holds declared handlers, their outcomes
// and the rows of defineFlow.
import {
  type Answers,
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  FAILURE,
  type FailureData,
  type Implementation,
  type InstanceOf,
  ignored,
  noOutcome,
  ok,
  passedByCaller,
  type Result,
  rejected,
  type StateManager,
  StateResult,
  timedOut,
} from "../..";

declare const sm: StateManager;
declare const result: Result;

export const lamp = defineState<{ level: number; label: string }>()
  .name("lamp")
  .signals({ toggle: defineSignal("toggle") })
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
// The builder makes no such argument.
sm.addHandler(lamp.on.handlers.follow, ({ level }, { answer }) => answer.followed()); // EXPECT ERROR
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
// noOutcome is a stand-in's answer, never an implementation's.
sm.addHandler(lamp.on.handlers.light, () => noOutcome); // EXPECT ERROR
// A refusal's data is of the declared type.
sm.addHandler(lamp.off.handlers.release, (_args, { answer }) => answer.stuck({ why: 1 })); // EXPECT ERROR
// A commit delegate keeps the outcome's type.
sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => answer.dark().onCommit(() => {}));
// A commit handler's outcome carries no commit delegate: its step has committed already.
sm.addHandler(lamp.on.handlers.announce, (_args, { answer }) => answer.quiet().onCommit(() => {})); // EXPECT ERROR

export const kettle = defineState<{ cups: number }>()
  .name("kettle")
  .variant("cold", {
    initial: true,
    handlers: { pour: { on: "call", args: passedByCaller<{ cups: number }>(), outcomes: { poured: ok() } } },
  })
  .variant("boiling", {
    async: true,
    handlers: { heat: { on: "transition", args: () => ({}), outcomes: { hot: ok() } } },
  })
  .variant("hot", { handlers: { whistle: { on: "background", args: () => ({}), outcomes: { whistled: ok() } } } })
  .build();

// The exported type annotates an implementation of every moment, as addHandler takes it: one that answers at once for
// an enter, update, exit or call handler, by a promise for a transition handler, either way for a commit or a
// background handler.
const light: Implementation<typeof lamp.on.handlers.light> = (_args, { answer }) => answer.lit({ watts: 1 });
const follow: Implementation<typeof lamp.on.handlers.follow> = (_args, { answer }) => answer.followed();
const release: Implementation<typeof lamp.off.handlers.release> = (_args, { answer }) => answer.released();
const pour: Implementation<typeof kettle.cold.handlers.pour> = (_args, { answer }) => answer.poured();
const heat: Implementation<typeof kettle.boiling.handlers.heat> = async (_args, { answer }) => answer.hot();
const announce: Implementation<typeof lamp.on.handlers.announce> = async (_args, { answer }) => answer.announced();
const whistle: Implementation<typeof kettle.hot.handlers.whistle> = (_args, { answer }) => answer.whistled();
sm.addHandler(lamp.on.handlers.light, light);
sm.addHandler(lamp.on.handlers.follow, follow);
sm.addHandler(lamp.off.handlers.release, release);
sm.addHandler(kettle.cold.handlers.pour, pour);
sm.addHandler(kettle.boiling.handlers.heat, heat);
sm.addHandler(lamp.on.handlers.announce, announce);
sm.addHandler(kettle.hot.handlers.whistle, whistle);
// An enter handler that answers by a promise is refused where it is written, as is a transition handler that answers
// at once.
export const lateLight: Implementation<typeof lamp.on.handlers.light> = async (_a, { answer }) => answer.dark(); // EXPECT ERROR
export const quickHeat: Implementation<typeof kettle.boiling.handlers.heat> = (_a, { answer }) => answer.hot(); // EXPECT ERROR

const p = defineState<{ n: number }>().name("probe");
// An exit handler declares no ok outcome with data: the node it leaves holds no instance to fold it into.
p.variant("a", { handlers: { h: { on: "exit", args: () => ({}), outcomes: { o: ok<{ n: 1 }>() } } } }); // EXPECT ERROR
// A commit handler declares no data.
p.variant("b", { handlers: { h: { on: "commit", args: () => ({}), outcomes: { o: ok<{ n: 1 }>() } } } }); // EXPECT ERROR
// A commit handler declares no refusal: it runs after the commit and cannot refuse it.
p.variant("c", { handlers: { h: { on: "commit", args: () => ({}), outcomes: { o: rejected() } } } }); // EXPECT ERROR
// The engine answers a timedOut for a background handler only, so no other handler declares one.
p.variant("d", { handlers: { h: { on: "background", args: () => ({}), outcomes: { late: timedOut(5) } } } });
p.variant("e", { handlers: { h: { on: "enter", args: () => ({}), outcomes: { late: timedOut(5) } } } }); // EXPECT ERROR
p.variant("f", { handlers: { h: { on: "update", args: () => ({}), outcomes: { late: timedOut(5) } } } }); // EXPECT ERROR
p.variant("g", { handlers: { h: { on: "exit", args: () => ({}), outcomes: { late: timedOut(5) } } } }); // EXPECT ERROR
p.variant("i", { handlers: { h: { on: "call", args: passedByCaller(), outcomes: { late: timedOut(5) } } } }); // EXPECT ERROR
p.variant("j", { async: true, handlers: { h: { on: "transition", args: () => ({}), outcomes: { t: timedOut(5) } } } }); // EXPECT ERROR
// An update handler's builder gets the node's instance and its key: it reads no other state, nor the parent.
p.variant("k", { handlers: { h: { on: "update", args: (_n, { key }) => ({ key }), outcomes: { o: ok() } } } });
p.variant("l", { handlers: { h: { on: "update", args: (_n, c) => ({ x: c.read("lamp") }), outcomes: { o: ok() } } } }); // EXPECT ERROR
p.variant("m", { handlers: { h: { on: "update", args: (_n, ctx) => ({ x: ctx.parent }), outcomes: { o: ok() } } } }); // EXPECT ERROR

// The row of an enter or update outcome with data folds it, typed by the outcome's data.
defineFlow(lamp.on, { outcomes: { lit: (l, { watts }) => ({ ...l, level: watts }) } });
// The row of lit is missing.
defineFlow(lamp.on, { outcomes: {} }); // EXPECT ERROR
// The rows are required while an outcome folds.
defineFlow(lamp.on, {}); // EXPECT ERROR
// A row takes the outcome's data as declared.
defineFlow(lamp.on, { outcomes: { lit: (l, { volts }: { volts: number }) => ({ ...l, level: volts }) } }); // EXPECT ERROR
// A variant whose outcomes carry no data needs no row.
defineFlow(lamp.off, { signals: { toggle: (l) => lamp.on(l) } });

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

// A fact may not share its name with a signal of its state, whichever of .signals() and .facts() comes first: a
// variant keeps the reducers of both in one record by name.
const close = defineSignal("close");
const closed = defineFact("close");
defineState().name("door").signals({ close }).facts({ close: closed }); // EXPECT ERROR
defineState().name("door").facts({ close: closed }).signals({ close }); // EXPECT ERROR
// .signals() takes signals and .facts() facts: a fact's factory carries its kind in its type, as a signal's does.
defineState().name("door").signals({ close }).facts({ closed });
defineState().name("door").signals({ closed }); // EXPECT ERROR
defineState().name("door").facts({ close }); // EXPECT ERROR
// A set typed by an interface, which has no index signature, is taken too.
interface DoorSignals {
  readonly close: typeof close;
}
interface DoorFacts {
  readonly closed: typeof closed;
}
const doorSignals: DoorSignals = { close };
const doorFacts: DoorFacts = { closed };
defineState().name("door").signals(doorSignals).facts(doorFacts);

type Loaded = { manifest: string };
const signals = { play: defineSignal<{ url: string }>("play"), stop: defineSignal("stop") };

export const player = defineState<{ url: string; manifest: string | null }>()
  .name("player")
  .signals(signals)
  .variant("idle", { initial: true })
  .variant("active", {
    async: true,
    handlers: { load: { on: "transition", args: (s) => ({ url: s.url }), outcomes: { loaded: ok<Loaded>() } } },
  })
  .variant("failed")
  .build();

export const encoder = defineState<{ id: string }>()
  .name("encoder")
  .variant("active", {
    initial: true,
    handlers: { create: { on: "enter", args: () => ({}), outcomes: { created: ok<{ id: string }>() } } },
  })
  .build();

// An outcome's row takes (next, data, ctx); an element's key is ctx.key.
defineFlow(encoder.active, {
  outcomes: { created: (e, data, ctx) => ({ ...e, id: `${String(ctx.key)}/${data.id}` }) },
});
// A fourth parameter: nothing passes one.
defineFlow(encoder.active, { outcomes: { created: (e, _data, _ctx, key: unknown) => ({ ...e, id: String(key) }) } }); // EXPECT ERROR
// A transition's outcome with data folds on its variant as an enter outcome does, so its row is required too: no
// outcomes group.
defineFlow(player.active, { signals: { stop: (s) => player.idle(s) } }); // EXPECT ERROR
// An empty outcomes group.
defineFlow(player.active, { signals: { stop: (s) => player.idle(s) }, outcomes: {} }); // EXPECT ERROR

// FAILURE's row: any variant may take it among its outcome rows, whatever it declares; it gets the kind, the reason and
// the error.
defineFlow(player.failed, {
  signals: { play: (s) => s },
  outcomes: { [FAILURE]: (s, { reason }) => ({ ...s, url: reason ?? s.url }) },
});
defineFlow(player.active, {
  signals: { stop: (s) => player.idle(s) },
  outcomes: { loaded: (s, data) => ({ ...s, manifest: data.manifest }), [FAILURE]: (s) => s },
});
defineFlow(encoder.active, {
  outcomes: { created: (e) => e, [FAILURE]: (e, failure, ctx) => ({ ...e, id: `${ctx.key}` }) },
});
// A variant with neither signals nor outcomes that fold may define FAILURE's row, or nothing.
export const bulb = defineState<{ on: boolean }>().name("bulb").variant("idle", { initial: true }).build();
defineFlow(bulb.idle, { outcomes: { [FAILURE]: (b, { reason }) => ({ ...b, on: reason === undefined }) } });
defineFlow(bulb.idle, {});
// Its data is { kind, reason?: string, error?: unknown, ... }.
defineFlow(bulb.idle, { outcomes: { [FAILURE]: (b, failure: { reason: number }) => b } }); // EXPECT ERROR
defineFlow(bulb.idle, {
  outcomes: { [FAILURE]: (b, { kind, error }) => ({ ...b, on: kind === "timeout" && error instanceof Error }) },
});
// Its kind is rejected, error, timeout or aborted; disposed is a kind of TransitionAborted only.
defineFlow(bulb.idle, { outcomes: { [FAILURE]: (b, { kind }) => ({ ...b, on: kind === "disposed" }) } }); // EXPECT ERROR
// Its error is unknown until narrowed.
defineFlow(bulb.idle, { outcomes: { [FAILURE]: (b, { error }) => ({ ...b, on: error.message === "" }) } }); // EXPECT ERROR
// It returns props or an instance of the state, as any outcome's row.
defineFlow(bulb.idle, { outcomes: { [FAILURE]: () => ({ on: 1 }) } }); // EXPECT ERROR
// An outcome a handler of the variant declares under the name failure is another outcome.
export const valve = defineState<{ note: string }>()
  .name("valve")
  .variant("shut", {
    initial: true,
    handlers: { check: { on: "enter", args: () => ({}), outcomes: { failure: ok<{ note: string }>() } } },
  })
  .build();
defineFlow(valve.shut, {
  outcomes: {
    failure: (v, { note }) => ({ ...v, note }),
    [FAILURE]: (v, { reason }) => ({ ...v, note: reason ?? "" }),
  },
});

// A row under a name no handler of the variant declares takes another state's outcome of that name; it annotates the
// data's type, and answers as a signal reducer does.
export const viewer = defineState<{ url: string }>()
  .name("viewer")
  .signals(signals)
  .variant("idle", { initial: true })
  .variant("watching")
  .build();
defineFlow(viewer.idle, {
  outcomes: { loaded: (v, { manifest }: Loaded) => viewer.watching({ ...v, url: manifest }) },
});
defineFlow(viewer.watching, { outcomes: { loaded: () => StateResult.ignored("watching already") } });
// Without an annotation the data is never, so there is nothing to read.
defineFlow(viewer.idle, { outcomes: { loaded: (v, data) => ({ ...v, url: data.manifest }) } }); // EXPECT ERROR
// It returns what a signal reducer returns, so props of another shape do not compile.
defineFlow(viewer.idle, { outcomes: { loaded: () => ({ url: 1 }) } }); // EXPECT ERROR

// A union payload: one factory takes any member of the union, and a reducer narrows the signal by its discriminant.
const seek = defineSignal<{ by: "time"; time: number } | { by: "frame"; frame: number }>("seek");
export const seekByTime = seek({ by: "time", time: 1 });
export const seekByFrame = seek({ by: "frame", frame: 25 });

// One member's discriminant with another member's field.
seek({ by: "time", frame: 25 }); // EXPECT ERROR

export const clip = defineState<{ at: number }>()
  .name("clip")
  .signals({ seek })
  .variant("paused", { initial: true })
  .build();
defineFlow(clip.paused, { signals: { seek: (c, s) => ({ ...c, at: s.by === "time" ? s.time : s.frame / 25 }) } });

// A member's field read before the discriminant narrows the signal.
defineFlow(clip.paused, { signals: { seek: (c, s) => ({ ...c, at: s.time }) } }); // EXPECT ERROR

// Reducers: ok and transition take instances; props answer bare.
defineFlow(player.failed, { signals: { play: (s, { url }) => ({ ...s, url }) } });
defineFlow(player.failed, { signals: { play: (s) => StateResult.ok(player.active(s), player.failed(s)) } });
// A function as failed.
defineFlow(player.failed, { signals: { play: (s) => StateResult.ok(player.active(s), () => player.failed(s)) } }); // EXPECT ERROR
// Props as ok's next.
defineFlow(player.failed, { signals: { play: (s) => StateResult.ok({ ...s }) } }); // EXPECT ERROR
// Unrelated props as ok's next.
defineFlow(player.failed, { signals: { play: () => StateResult.ok({ nonsense: true }) } }); // EXPECT ERROR
// Wrong props, bare.
defineFlow(player.failed, { signals: { play: (s) => ({ ...s, url: 1 }) } }); // EXPECT ERROR
// Props as failed.
defineFlow(player.failed, { signals: { play: (s) => StateResult.ok(player.active(s), { ...s }) } }); // EXPECT ERROR
// A failed instance of another state.
defineFlow(player.failed, { signals: { play: (s) => StateResult.ok(player.active(s), encoder.active({ id: "e" })) } }); // EXPECT ERROR
// A definition's call is typed as its variants' calls are, so it fits ok's failed.
defineFlow(player.failed, { signals: { play: (s, _signal, ctx) => StateResult.ok(player.active(s), player(ctx)) } });
// transition takes next, temp and failed, all instances, and the options fourth.
defineFlow(player.failed, {
  signals: { play: (s) => StateResult.transition(player.active(s), player.idle(s), player.failed(s)) },
});
defineFlow(player.failed, {
  signals: {
    play: (s) => StateResult.transition(player.active(s), player.idle(s), player.failed(s), { timeoutMs: 1 }),
  },
});
// A function as failed.
defineFlow(player.failed, {
  signals: { play: (s) => StateResult.transition(player.active(s), player.idle(s), () => player.failed(s)) }, // EXPECT ERROR
});
// next alone: temp and failed are required.
defineFlow(player.failed, { signals: { play: (s) => StateResult.transition(player.active(s)) } }); // EXPECT ERROR
// next and temp alone: failed is required.
defineFlow(player.failed, { signals: { play: (s) => StateResult.transition(player.active(s), player.idle(s)) } }); // EXPECT ERROR
// No temp.
defineFlow(player.failed, {
  signals: { play: (s) => StateResult.transition(player.active(s), undefined, player.failed(s)) }, // EXPECT ERROR
});
// The options where temp goes.
defineFlow(player.failed, {
  signals: { play: (s) => StateResult.transition(player.active(s), { timeoutMs: 1 }, player.failed(s)) }, // EXPECT ERROR
});
// The options where failed goes.
defineFlow(player.failed, {
  signals: { play: (s) => StateResult.transition(player.active(s), player.idle(s), { timeoutMs: 1 }) }, // EXPECT ERROR
});
// Props as transition's next.
defineFlow(player.failed, {
  signals: { play: (s) => StateResult.transition({ ...s }, player.idle(s), player.failed(s)) }, // EXPECT ERROR
});
// Props as temp.
defineFlow(player.failed, {
  signals: { play: (s) => StateResult.transition(player.active(s), { ...s }, player.failed(s)) }, // EXPECT ERROR
});
// Props as failed.
defineFlow(player.failed, {
  signals: { play: (s) => StateResult.transition(player.active(s), player.idle(s), { ...s }) }, // EXPECT ERROR
});
// An options key other than timeoutMs.
defineFlow(player.failed, {
  signals: {
    play: (s) => StateResult.transition(player.active(s), player.idle(s), player.failed(s), { timeout: 5 }), // EXPECT ERROR
  },
});
// Another state's instance as temp.
defineFlow(player.failed, {
  signals: {
    play: (s) => StateResult.transition(player.active(s), encoder.active({ id: "e" }), player.failed(s)), // EXPECT ERROR
  },
});

// The state's name is part of an instance's type: two states with the same props give two types.
export const torch = defineState<{ on: boolean }>().name("torch").variant("idle", { initial: true }).build();
export const sameProps: InstanceOf<typeof bulb> = torch.idle({ on: true }); // EXPECT ERROR

// A reducer's answer and a handler's answer do not mix: a StateResult from an implementation, and an outcome from a
// row.
sm.addHandler(lamp.on.handlers.light, () => StateResult.ignored("dark")); // EXPECT ERROR
defineFlow(lamp.off, { signals: { toggle: () => dark } }); // EXPECT ERROR

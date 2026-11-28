// A compile fixture for typing.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no
// other line may. The comment above a marked line says why it must fail. It holds declared handlers, their outcomes
// and the rows of defineFlow's grouped form first, then what only the adders, named results, mocks, observers and
// defineFlow's positional form type.
import {
  type Answers,
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  FAILURE,
  type FailureData,
  HandlerResult,
  type Implementation,
  type InstanceOf,
  type Items,
  ignored,
  mockHandlers,
  noOutcome,
  observe,
  ok,
  passedByCaller,
  type Result,
  rejected,
  type StateDefinition,
  type StateManager,
  StateResult,
  type StateVariant,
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
// A variant with neither signals nor outcomes that fold has FAILURE's row alone to define.
export const bulb = defineState<{ on: boolean }>().name("bulb").variant("idle", { initial: true }).build();
defineFlow(bulb.idle, { outcomes: { [FAILURE]: (b, { reason }) => ({ ...b, on: reason === undefined }) } });
// Without it, it has nothing to define.
defineFlow(bulb.idle, {}); // EXPECT ERROR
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

// What only the adders, named results, mocks, observers and defineFlow's positional form type, below.

const parseLoaded = (data: unknown): Loaded => data as Loaded;

export const driver = defineState<{ url: string; manifest: string | null }>()
  .name("driver")
  .signals(signals)
  .variant("idle", { initial: true })
  .variant("active", { async: true, results: { loaded: (d) => parseLoaded(d) } })
  .variant("seeking", { async: true })
  .variant("failed")
  .build();

export const producer = defineState<{ id: string }>()
  .name("producer")
  .variant("active", { initial: true, results: { created: (d) => d as { id: string } } })
  .build();

// Result reducers: a state with signals takes them second, one without signals first.
defineFlow(
  driver.active,
  { stop: (s) => driver.idle(s) },
  { loaded: (s, data) => ({ ...s, manifest: data.manifest }) },
);
defineFlow(producer.active, { created: (p, data) => ({ ...p, id: data.id }) });

// A variant's named result fits only its own handlers; the four plain results fit all.
sm.addEnterHandler(driver.active, () => driver.active.results.loaded({ manifest: "m" }));
sm.addUpdateHandler(driver.active, () => driver.active.results.loaded({ manifest: "m" }));
sm.addEnterHandler(driver.failed, () => HandlerResult.rejected("no"));
sm.addExitHandler(driver.active, () => HandlerResult.ok());
// The wrong data shape.
sm.addEnterHandler(driver.active, () => driver.active.results.loaded({ manifest: 1 })); // EXPECT ERROR
// An unknown result name.
sm.addEnterHandler(driver.active, () => driver.active.results.nope({ manifest: "m" })); // EXPECT ERROR
// A sibling variant's result: the variant comes from the first argument only.
sm.addEnterHandler(driver.failed, () => driver.active.results.loaded({ manifest: "m" })); // EXPECT ERROR
sm.addUpdateHandler(driver.failed, () => driver.active.results.loaded({ manifest: "m" })); // EXPECT ERROR
// An exit handler takes no named result.
sm.addExitHandler(driver.active, () => driver.active.results.loaded({ manifest: "m" })); // EXPECT ERROR
// StateResult and HandlerResult do not mix: a StateResult from a handler.
sm.addEnterHandler(driver.idle, () => StateResult.ok(driver.idle({ url: "", manifest: null }))); // EXPECT ERROR

// An enter handler is synchronous: a promise from it does not compile.
sm.addEnterHandler(driver.active, async () => HandlerResult.ok()); // EXPECT ERROR

// Enter and update handlers get the step's AbortSignal fifth.
sm.addEnterHandler(driver.active, (_state, _snapshot, _prev, _key, signal) => {
  signal.addEventListener("abort", () => {});
  return HandlerResult.ok();
});
sm.addUpdateHandler(driver.active, (_state, _snapshot, _prev, _key, signal) => {
  signal.addEventListener("abort", () => {});
  return HandlerResult.ok();
});
// A sixth parameter: nothing passes one.
sm.addEnterHandler(driver.active, (_state, _snapshot, _prev, _key, _signal, _more: unknown) => HandlerResult.ok()); // EXPECT ERROR
sm.addUpdateHandler(driver.active, (_state, _snapshot, _prev, _key, _signal, _more: unknown) => HandlerResult.ok()); // EXPECT ERROR
// An exit handler gets no signal.
sm.addExitHandler(driver.active, (_state, _snapshot, _prev, _key, _signal: unknown) => HandlerResult.ok()); // EXPECT ERROR

// Transition handlers: a promise of a plain result, or of a named result of their own variant.
sm.addTransitionHandler(driver.active, async () => driver.active.results.loaded({ manifest: "m" }));
sm.addTransitionHandler(driver.active, async () => HandlerResult.rejected("no manifest"));
sm.addTransitionHandler(driver.active, async (next, _snapshot, _prev, _key, signal) => {
  signal.throwIfAborted();
  return next.url === "" ? HandlerResult.rejected("no url") : driver.active.results.loaded({ manifest: next.url });
});
// A sibling variant's result: the variant comes from the first argument only.
sm.addTransitionHandler(driver.seeking, async () => driver.active.results.loaded({ manifest: "m" })); // EXPECT ERROR
// A result that is no promise.
sm.addTransitionHandler(driver.active, () => HandlerResult.ok()); // EXPECT ERROR
// Only a variant declared with { async: true } takes transition handlers.
sm.addTransitionHandler(driver.failed, async () => HandlerResult.ok()); // EXPECT ERROR
// Only a literal true marks a variant asynchronous in its type: a boolean flag may be false when the code runs.
declare const flag: boolean;
export const flagged = defineState<{ n: number }>()
  .name("flagged")
  .variant("idle", { initial: true })
  .variant("maybe", { async: flag })
  .build();
sm.addTransitionHandler(flagged.maybe, async () => HandlerResult.ok()); // EXPECT ERROR

// Handlers written as class methods without return annotations, as services write them.
class Service {
  onActivate() {
    return driver.active.results.loaded({ manifest: "m" });
  }
  onCreate() {
    return producer.active.results.created({ id: "p" });
  }
  async onLoad() {
    return driver.active.results.loaded({ manifest: "m" });
  }
  async onCreated() {
    return producer.active.results.created({ id: "p" });
  }
}
sm.addEnterHandler(driver.active, new Service().onActivate);
// Another state's result, from an unannotated method.
sm.addEnterHandler(driver.active, new Service().onCreate); // EXPECT ERROR
sm.addTransitionHandler(driver.active, new Service().onLoad);
// Another state's result, from an unannotated async method.
sm.addTransitionHandler(driver.active, new Service().onCreated); // EXPECT ERROR

// Mocks are typed as the handlers they replace.
export const mocked = mockHandlers(driver.active, { enter: () => driver.active.results.loaded({ manifest: "m" }) });
export const mockedUpdate = mockHandlers(driver.active, {
  update: () => driver.active.results.loaded({ manifest: "m" }),
});
export const mockedWork = mockHandlers(driver.active, {
  transition: async () => driver.active.results.loaded({ manifest: "m" }),
});
// Another state's result from a mock.
mockHandlers(producer.active, { enter: () => driver.active.results.loaded({ manifest: "m" }) }); // EXPECT ERROR
mockHandlers(driver.active, { transition: async () => producer.active.results.created({ id: "p" }) }); // EXPECT ERROR
// A variant that is not asynchronous takes mocks of every kind but transition.
export const mockedEntry = mockHandlers(driver.failed, { enter: () => HandlerResult.ok() });
mockHandlers(driver.failed, { transition: async () => HandlerResult.ok() }); // EXPECT ERROR

// A union of asynchronous variants, as indexing definitions by a union of kinds gives, takes one transition mock: a
// function whose answer is a named result of any of them, with no cast.
export const scanner = defineState<{ url: string; manifest: string | null }>()
  .name("scanner")
  .variant("idle", { initial: true })
  .variant("active", { async: true, results: { loaded: (d) => parseLoaded(d) } })
  .build();
declare const eitherActive: typeof driver.active | typeof scanner.active;
declare const load: () => Promise<HandlerResult<"driver.active" | "scanner.active">>;
export const mockedEither = mockHandlers(eitherActive, { transition: load });

// A union with a variant that is not asynchronous takes no transition mock.
declare const activeOrFailed: typeof driver.active | typeof driver.failed;
mockHandlers(activeOrFailed, { transition: async () => HandlerResult.ok() }); // EXPECT ERROR

// StateResult and HandlerResult do not mix: a HandlerResult from a reducer.
defineFlow(driver.failed, { play: () => HandlerResult.ok() }); // EXPECT ERROR

// observe() takes variants of the target's states: the target's type must have a prop under each variant's state
// name, of that state's props or a subtype of them, where applyFlow puts the instance, or hold that state's instances
// below its top-level props, in a prop or an Items, at any depth.
export const part = defineState<{ n: number }>().name("part").variant("on", { initial: true }).build();
export const twin = defineState<{ n: number }>().name("twin").variant("on", { initial: true }).build();
export const solo = defineState<{ n: number }>().name("solo").variant("on", { initial: true }).build();
export const holder = defineState<{ part: InstanceOf<typeof part>; n: number }>()
  .name("holder")
  .variant("x", { initial: true })
  .variant("y")
  .build();
declare const target: { holder: { part: InstanceOf<typeof part>; n: number }; solo: InstanceOf<typeof solo> };
observe(target, [holder.x, holder.y, solo.on], () => {});
observe(
  target,
  [holder.x],
  (state) => state.part,
  (a, b) => a.n !== b.n,
);
// A variant of a nested state the target holds, alone or with top-level ones; the callback gets the node's path.
observe(target, [part.on], (state, path) => `${path}: ${state.n}`);
observe(target, [holder.x, part.on], () => {});
// A variant of a state outside the target, though its props are those of a top-level state.
observe(target, [twin.on], () => {}); // EXPECT ERROR
// One variant of the array outside the target is enough.
observe(target, [solo.on, twin.on], () => {}); // EXPECT ERROR
// The elements of an Items, two levels below the target's props.
export const cam = defineState<{ id: string }>().name("cam").variant("live", { initial: true }).build();
export const rack = defineState<{ cams: Items<typeof cam> }>().name("rack").variant("up", { initial: true }).build();
declare const site: { hall: { rack: InstanceOf<typeof rack> } };
observe(site, [cam.live, rack.up], () => {});
observe(site, [twin.on], () => {}); // EXPECT ERROR
// A nested state in an optional or nullable prop is held too.
declare const maybe: { hall: { rack?: InstanceOf<typeof rack> | null } };
observe(maybe, [cam.live, rack.up], () => {});
// So is an Items in an optional or nullable prop.
declare const crowd: { hall: { cams?: Items<typeof cam> | null } };
observe(crowd, [cam.live], () => {});
observe(crowd, [twin.on], () => {}); // EXPECT ERROR
// A prop typed any holds no state the types can name, so it lets no variant through.
declare const loose: { holder: { part: InstanceOf<typeof part>; n: number; extra: any } };
observe(loose, [twin.on], () => {}); // EXPECT ERROR
// A state whose props hold its own instances is searched down to a bounded depth.
interface NodeProps {
  label: string;
  children: Items<NodeDef>;
}
type NodeDef = StateDefinition<NodeProps, "leaf", unknown, "node">;
declare const node: NodeDef;
export const tree = defineState<{ root: InstanceOf<NodeDef> }>().name("tree").variant("on", { initial: true }).build();
declare const forest: { tree: { root: InstanceOf<NodeDef> } };
observe(forest, [tree.on, node.leaf], () => {});
observe(forest, [twin.on], () => {}); // EXPECT ERROR
// Inside a class the target is `this`, which the check resolves through the class for a top-level state's variant;
// the search for nested states cannot resolve it, so a nested state's variant needs a reference typed as the class.
export class Owner {
  readonly holder: { part: InstanceOf<typeof part>; n: number } = { part: part.on({ n: 0 }), n: 0 };
  readonly solo: InstanceOf<typeof solo> = solo.on({ n: 0 });
  constructor() {
    observe(this, [holder.x, solo.on], (state) => state);
    observe(this, [twin.on], () => {}); // EXPECT ERROR
    observe(this, [part.on], () => {}); // EXPECT ERROR
    observe(this as Owner, [part.on, solo.on], (state) => state);
  }
}
// A prop narrower than the state's props, as an initial value infers it, is still where applyFlow puts the instance.
declare const narrow: { solo: { n: 0 } };
observe(narrow, [solo.on], () => {});
// A target whose type leaves its props open has no prop for the state.
declare const open: Record<string, unknown>;
observe(open, [solo.on], () => {}); // EXPECT ERROR
// A variant whose type names no state, as generic code types them, leaves nothing to check: the call compiles, and its
// observer fires for whatever node of the target holds its state.
declare const unnamed: StateVariant<{ n: number }>;
observe(target, [unnamed], () => {});

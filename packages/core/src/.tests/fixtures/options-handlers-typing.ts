// A compile fixture for typing.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no
// other line may. The comment above a marked line says why it must fail. It holds handlers declared the older way, in
// a variant's options, and what only that way can write: rows under defineFlow's `outcomes` (required for an outcome
// that folds, allowed for another state's outcome of the same name), the FAILURE row among them, and a call asked for
// by the handler's ref.
import {
  defineFlow,
  defineSignal,
  defineState,
  FAILURE,
  ignored,
  type OutcomeData,
  ok,
  passedByCaller,
  rejected,
  StateResult,
  timedOut,
} from "../..";

export const lamp = defineState<{ level: number }>()
  .name("lamp")
  .variant("on", {
    initial: true,
    handlers: { light: { on: "enter", args: (l) => ({ level: l.level }), outcomes: { lit: ok<{ watts: number }>() } } },
  })
  .build();

// The row of an enter or update outcome with data folds it, typed by the outcome's data.
defineFlow(lamp.on, { outcomes: { lit: (l, { watts }) => ({ ...l, level: watts }) } });
// An outcome that folds needs its row: an empty outcomes group does not have it,
defineFlow(lamp.on, { outcomes: {} }); // EXPECT ERROR
// nor does a flow with no outcomes group.
defineFlow(lamp.on, {}); // EXPECT ERROR
// A row takes the outcome's data as declared.
defineFlow(lamp.on, { outcomes: { lit: (l, { volts }: { volts: number }) => ({ ...l, level: volts }) } }); // EXPECT ERROR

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
// outcomes group,
defineFlow(player.active, { signals: { stop: (s) => player.idle(s) } }); // EXPECT ERROR
// or an empty one.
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

export const mic = defineState<{ constraints: string; track: number | null }>()
  .name("mic")
  .signals(signals)
  .variant("off", { initial: true })
  .variant("live", {
    handlers: {
      openTrack: {
        on: "background",
        args: (m) => ({ constraints: m.constraints }),
        outcomes: { gotTrack: ok<{ track: number }>(), nothingAsked: ignored("no audio"), refused: rejected() },
      },
    },
  })
  .variant("streaming")
  .build();

// A row for each background outcome that carries data or refuses; the one for nothingAsked may be left out.
defineFlow(mic.live, {
  signals: { stop: (m) => mic.off(m) },
  outcomes: { gotTrack: (m, { track }) => mic.streaming({ ...m, track }), refused: (m) => m },
});
// The row of refused is missing,
defineFlow(mic.live, { outcomes: { gotTrack: (m, { track }) => mic.streaming({ ...m, track }) } }); // EXPECT ERROR
// and so are both rows with no outcomes group.
defineFlow(mic.live, { signals: { stop: (m) => mic.off(m) } }); // EXPECT ERROR
// A row takes the outcome's data as declared.
defineFlow(mic.live, { outcomes: { gotTrack: (m, { stream }: { stream: string }) => m, refused: (m) => m } }); // EXPECT ERROR

export const door = defineState<{ n: number }>()
  .name("door")
  .variant("shut", { initial: true })
  .variant("opening", {
    handlers: { swing: { on: "background", args: () => ({}), outcomes: { swung: ok(), tooSlow: timedOut(5000) } } },
  })
  .build();
// A timedOut refuses, so its row is required.
defineFlow(door.opening, {}); // EXPECT ERROR
defineFlow(door.opening, { outcomes: { tooSlow: (d) => door.shut(d) } });

// Another state's row names the data of a background outcome it takes by the handler's declaration.
const meter = defineState<{ live: boolean }>().name("meter").variant("on", { initial: true }).build();
type GotTrack = OutcomeData<typeof mic.live.handlers.openTrack, "gotTrack">;
defineFlow(meter.on, { outcomes: { gotTrack: (m, { track }: GotTrack) => ({ ...m, live: track > 0 }) } });
// The declaration's data has no such member.
defineFlow(meter.on, { outcomes: { gotTrack: (m, { stream }: GotTrack) => ({ ...m, live: stream !== null }) } }); // EXPECT ERROR

// A row of the variant asks for its own call by the handler's ref, with the declared arguments.
type Ws = { ws: string };
export const socket = defineState<Ws>()
  .name("socket")
  .signals({ tick: defineSignal("tick") })
  .variant("live", {
    initial: true,
    handlers: { sendPing: { on: "call", args: passedByCaller<Ws>(), outcomes: { pinged: ok() } } },
  })
  .variant("closed", {
    handlers: { reopen: { on: "call", args: passedByCaller<Ws>(), outcomes: { reopened: ok() } } },
  })
  .build();
// The arguments are the declared ones.
StateResult.call(socket.live.handlers.sendPing, { socket: "" }); // EXPECT ERROR
// A row calls only a call of its own variant.
defineFlow(socket.closed, { signals: { tick: (s) => StateResult.call(socket.live.handlers.sendPing, s) } }); // EXPECT ERROR
// A handler of another moment is no call.
StateResult.call(lamp.on.handlers.light, { level: 1 }); // EXPECT ERROR

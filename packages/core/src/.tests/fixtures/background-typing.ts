// A compile fixture for background.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no other
// line may. The comment above a marked line says why it must fail.
import {
  type DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  ignored,
  type OutcomeData,
  type OutcomeSpec,
  ok,
  rejected,
  type StateManager,
  threw,
  timedOut,
} from "../..";

declare const sm: StateManager;
type Track = { id: number };
declare const track: DisposableBox<Track>;

const signals = { close: defineSignal("close") };

export const mic = defineState<{ constraints: string; track: DisposableBox<Track> | null }>()
  .name("mic")
  .signals(signals)
  .variant("off", { initial: true })
  .variant("live")
  .variant("streaming")
  .build();

// A row for each outcome that carries data or refuses; the one for nothingAsked may be left out.
export const micLive = defineFlow(mic.live, {
  signals: { close: (m) => mic.off(m) },
  handlers: {
    openTrack: {
      on: "background",
      args: (m) => ({ constraints: m.constraints }),
      outcomes: {
        gotTrack: ok<{ track: DisposableBox<Track> }>().row((m, { track }) => mic.streaming({ ...m, track })),
        nothingAsked: ignored(),
        refused: rejected().row((m) => m),
      },
    },
  },
});

// The arguments and the outcomes are the declaration's.
sm.implement(micLive.openTrack, async ({ constraints }, { answer }) =>
  constraints === "" ? answer.nothingAsked() : answer.gotTrack({ track }),
);
// A misspelled handler is no ref.
sm.implement(micLive.openTrak, async () => ({}) as never); // EXPECT ERROR
// A ref written by hand is no ref: only defineFlow gives one.
sm.implement({ id: "mic.live.openTrack" }, async () => ({}) as never); // EXPECT ERROR
// The builder makes no such argument.
sm.implement(micLive.openTrack, async ({ constrains }, { answer }) => answer.gotTrack(constrains)); // EXPECT ERROR
// The declaration names no such outcome.
sm.implement(micLive.openTrack, async (_args, { answer }) => answer.gotStream({ track })); // EXPECT ERROR
// An outcome's data is of the declared type.
sm.implement(micLive.openTrack, async (_args, { answer }) => answer.gotTrack({ track: 1 })); // EXPECT ERROR
// An outcome that carries data takes it.
sm.implement(micLive.openTrack, async (_args, { answer }) => answer.gotTrack()); // EXPECT ERROR

// The row of refused is missing.
defineFlow(mic.live, {
  handlers: {
    openTrack: { on: "background", args: () => ({}), outcomes: { refused: rejected() } }, // EXPECT ERROR
  },
});
// A row takes the outcome's data as declared. The compiler reports a mistake in a background handler's row at the
// handler's key too, so this handler is written on one line.
const gotTrack = ok<{ track: DisposableBox<Track> }>();
defineFlow(mic.live, {
  handlers: {
    h: { on: "background", args: () => ({}), outcomes: { gotTrack: gotTrack.row((m, data: { stream: string }) => m) } }, // EXPECT ERROR
  },
});

// Another state's row names the data of an outcome it takes by the handler's declaration.
const meter = defineState<{ live: boolean }>().name("meter").variant("on", { initial: true }).build();
type GotTrack = OutcomeData<typeof micLive.openTrack, "gotTrack">;
defineFlow(meter.on, {
  takes: [
    {
      from: () => [micLive.openTrack],
      rows: { gotTrack: (m, { track }: GotTrack) => ({ ...m, live: track.deref().id > 0 }) },
    },
  ],
});
// The declaration's data has no such member.
defineFlow(meter.on, {
  takes: [
    {
      from: () => [micLive.openTrack],
      rows: { gotTrack: (m, { stream }: GotTrack) => ({ ...m, live: stream !== null }) }, // EXPECT ERROR
    },
  ],
});
// The handler declares no outcome of that name.
export type Unnamed = OutcomeData<typeof micLive.openTrack, "gotStream">; // EXPECT ERROR

// Of a union of handlers, the name is one each declares, and the data is the union of theirs.
const bell = defineState<{ n: number }>().name("bell").variant("silent", { initial: true }).variant("ringing").build();
const bellRinging = defineFlow(bell.ringing, {
  handlers: {
    ring: {
      on: "background",
      args: () => ({}),
      outcomes: { gotTrack: ok<{ volume: number }>().row((b, { volume }) => ({ ...b, n: volume })) },
    },
  },
});
type EitherTrack = OutcomeData<typeof micLive.openTrack | typeof bellRinging.ring, "gotTrack">;
export const trackOrVolume = (data: EitherTrack) => ("track" in data ? data.track : data.volume);
// A member only one of them carries is not there to read.
export const volume = (data: EitherTrack) => data.volume; // EXPECT ERROR
// Only the microphone's handler declares refused.
export type Refused = OutcomeData<typeof micLive.openTrack | typeof bellRinging.ring, "refused">; // EXPECT ERROR

export const door = defineState<{ n: number }>()
  .name("door")
  .variant("shut", { initial: true })
  .variant("opening")
  .build();
const doorOpening = defineFlow(door.opening, {
  handlers: {
    swing: {
      on: "background",
      args: () => ({}),
      outcomes: { swung: ok(), tooSlow: timedOut(5000).row((d) => door.shut(d)) },
    },
  },
});
// The engine answers a timedOut: an implementation has no factory for it.
sm.implement(doorOpening.swing, async (_args, { answer }) => answer.tooSlow()); // EXPECT ERROR
// A timedOut refuses, so its row is required.
defineFlow(door.opening, {
  handlers: { swing: { on: "background", args: () => ({}), outcomes: { swung: ok(), tooSlow: timedOut(5000) } } }, // EXPECT ERROR
});

// The engine answers a threw for a background handler whose run failed: with its row it compiles, and no
// implementation has a factory for it.
const doorJammed = defineFlow(door.opening, {
  handlers: {
    swing: {
      on: "background",
      args: () => ({}),
      outcomes: { jammed: threw().row((d, { error }) => door.shut({ n: error ? 1 : 0 })) },
    },
  },
});
sm.implement(doorJammed.swing, async (_args, { answer }) => answer.jammed()); // EXPECT ERROR
// A threw refuses with data, so its row is required.
defineFlow(door.opening, {
  handlers: { swing: { on: "background", args: () => ({}), outcomes: { swung: ok(), jammed: threw() } } }, // EXPECT ERROR
});

// A background handler's builder gets the node's instance and its key: it reads no other state, nor the parent.
const latch = defineState<{ n: number }>().name("latch").variant("a", { initial: true }).build();
defineFlow(latch.a, { handlers: { h: { on: "background", args: (_l, { key }) => ({ key }), outcomes: { o: ok() } } } });
defineFlow(latch.a, { handlers: { h: { on: "background", args: (_l, c) => ({ x: c.read("mic") }), outcomes: {} } } }); // EXPECT ERROR
defineFlow(latch.a, { handlers: { h: { on: "background", args: (_l, ctx) => ({ x: ctx.parent }), outcomes: {} } } }); // EXPECT ERROR

// The string form an outcome declares for its data reads only the declared data.
export const misread = ok<{ n: number }>((data) => String(data.m)); // EXPECT ERROR

// Without a type argument, the data is the type of the string form's parameter.
const refusal = rejected((refused: { name: string }) => refused.name);
export const byName: OutcomeSpec<"rejected", { name: string }> = refusal;
export const byCode: OutcomeSpec<"rejected", { code: number }> = refusal; // EXPECT ERROR

// A declaration takes no sentence: a string is not a string form.
export const sentence = rejected<{ name: string }>("the browser refused"); // EXPECT ERROR
export const bareSentence = ok("the light is on"); // EXPECT ERROR

// A compile fixture for background.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no other
// line may. The comment above a marked line says why it must fail.
import {
  type DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  ignored,
  ok,
  rejected,
  type StateManager,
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
  .variant("live", {
    handlers: {
      openTrack: {
        on: "background",
        args: (m) => ({ constraints: m.constraints }),
        outcomes: {
          gotTrack: ok<{ track: DisposableBox<Track> }>(),
          nothingAsked: ignored("no audio"),
          refused: rejected(),
        },
      },
    },
  })
  .variant("streaming")
  .build();

// The arguments and the outcomes are the declaration's.
sm.addHandler(mic.live.handlers.openTrack, async ({ constraints }, { answer }) =>
  constraints === "" ? answer.nothingAsked() : answer.gotTrack({ track }),
);
// A misspelled handler is no ref.
sm.addHandler(mic.live.handlers.openTrak, async () => ({}) as never); // EXPECT ERROR
// A ref written by hand is no ref: only a variant's handlers give one.
sm.addHandler({ id: "mic.live.openTrack" }, async () => ({}) as never); // EXPECT ERROR
// The builder makes no such argument.
sm.addHandler(mic.live.handlers.openTrack, async ({ constrains }, { answer }) => answer.gotTrack(constrains)); // EXPECT ERROR
// The declaration names no such outcome.
sm.addHandler(mic.live.handlers.openTrack, async (_args, { answer }) => answer.gotStream({ track })); // EXPECT ERROR
// An outcome's data is of the declared type.
sm.addHandler(mic.live.handlers.openTrack, async (_args, { answer }) => answer.gotTrack({ track: 1 })); // EXPECT ERROR
// An outcome that carries data takes it.
sm.addHandler(mic.live.handlers.openTrack, async (_args, { answer }) => answer.gotTrack()); // EXPECT ERROR

// A row for each outcome that carries data or refuses; the one for nothingAsked may be left out.
defineFlow(mic.live, {
  signals: { close: (m) => mic.off(m) },
  outcomes: { gotTrack: (m, { track }) => mic.streaming({ ...m, track }), refused: (m) => m },
});
// The row of refused is missing.
defineFlow(mic.live, { outcomes: { gotTrack: (m, { track }) => mic.streaming({ ...m, track }) } }); // EXPECT ERROR
// The rows are required while an outcome needs one.
defineFlow(mic.live, { signals: { close: (m) => mic.off(m) } }); // EXPECT ERROR
// A row takes the outcome's data as declared.
defineFlow(mic.live, { outcomes: { gotTrack: (m, { stream }: { stream: string }) => m, refused: (m) => m } }); // EXPECT ERROR

export const door = defineState<{ n: number }>()
  .name("door")
  .variant("shut", { initial: true })
  .variant("opening", {
    handlers: { swing: { on: "background", args: () => ({}), outcomes: { swung: ok(), tooSlow: timedOut(5000) } } },
  })
  .build();

// The engine answers a timedOut: an implementation has no factory for it.
sm.addHandler(door.opening.handlers.swing, async (_args, { answer }) => answer.tooSlow()); // EXPECT ERROR
// A timedOut refuses, so its row is required.
defineFlow(door.opening, {}); // EXPECT ERROR
defineFlow(door.opening, { outcomes: { tooSlow: (d) => door.shut(d) } });

// A background handler's builder gets the node's instance and its key: it reads no other state, nor the parent.
const latch = defineState<{ n: number }>().name("latch");
latch.variant("a", { handlers: { h: { on: "background", args: (_l, { key }) => ({ key }), outcomes: { o: ok() } } } });
latch.variant("b", { handlers: { h: { on: "background", args: (_l, c) => ({ x: c.read("mic") }), outcomes: {} } } }); // EXPECT ERROR
latch.variant("c", { handlers: { h: { on: "background", args: (_l, ctx) => ({ x: ctx.parent }), outcomes: {} } } }); // EXPECT ERROR

// A compile fixture for call.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no other
// line may. The comment above a marked line says why it must fail.
import {
  defineFlow,
  defineSignal,
  defineState,
  ignored,
  ok,
  passedByCaller,
  rejected,
  type StateManager,
  StateResult,
} from "../..";

declare const sm: StateManager;

const signals = { tick: defineSignal("tick"), close: defineSignal("close") };
type Ws = { ws: string };

export const socket = defineState<Ws>()
  .name("socket")
  .signals(signals)
  .variant("live", { initial: true })
  .variant("closed")
  .build();

export const lamp = defineState<Ws>().name("lamp").signals(signals).variant("on", { initial: true }).build();

const probe = defineState<Ws>()
  .name("probe")
  .variant("meter", { initial: true })
  .variant("mint")
  .variant("bell")
  .variant("horn")
  .build();
// A call's ok outcome carries no data,
defineFlow(probe.meter, {
  handlers: {
    read: { on: "call", args: passedByCaller<Ws>(), outcomes: { level: ok<Ws>() } }, // EXPECT ERROR
  },
});
// and neither does its rejected one.
defineFlow(probe.mint, {
  handlers: {
    mint: { on: "call", args: passedByCaller<Ws>(), outcomes: { refused: rejected<Ws>() } }, // EXPECT ERROR
  },
});

// A row of the variant calls its own call by name with the declared arguments.
export const socketLive = defineFlow(socket.live, {
  signals: {
    tick: (s) => StateResult.call("sendPing", { ws: s.ws }),
    close: (s) => socket.closed(s),
  },
  handlers: {
    sendPing: {
      on: "call",
      args: passedByCaller<Ws>(),
      outcomes: { pinged: ok(), nothingToSend: ignored(), refused: rejected() },
    },
  },
});

// The implementation gets the arguments the row passes, the step's signal, and the factories of its outcomes.
sm.addHandler(socketLive.sendPing, ({ ws }, { answer, signal }) =>
  ws === "" || signal.aborted ? answer.nothingToSend() : answer.pinged(),
);
// It answers at once: a promise does not compile.
sm.addHandler(socketLive.sendPing, async (_args, { answer }) => answer.pinged()); // EXPECT ERROR
// Its factories take no data.
sm.addHandler(socketLive.sendPing, (_args, { answer }) => answer.pinged({ at: 1 })); // EXPECT ERROR

// The arguments are the declared ones.
defineFlow(socket.live, {
  signals: { tick: () => StateResult.call("sendPing", { socket: "" }) }, // EXPECT ERROR
  handlers: { sendPing: { on: "call", args: passedByCaller<Ws>(), outcomes: { pinged: ok() } } },
});
// A row calls only a call of its own variant.
defineFlow(socket.closed, {
  signals: { tick: (s) => StateResult.call("sendPing", s) }, // EXPECT ERROR
  handlers: { reopen: { on: "call", args: passedByCaller<Ws>(), outcomes: { reopened: ok() } } },
});
// A handler of another moment is no call.
defineFlow(lamp.on, {
  signals: { tick: () => StateResult.call("light", {}) }, // EXPECT ERROR
  handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } } },
});
// A call's arguments are passed by its row: a builder does not compile,
defineFlow(probe.bell, {
  handlers: { ring: { on: "call", args: (s: Ws) => ({ ws: s.ws }), outcomes: { rang: ok() } } }, // EXPECT ERROR
});
// and another moment's arguments are built, never passed.
defineFlow(probe.horn, {
  handlers: { blow: { on: "enter", args: passedByCaller<Ws>(), outcomes: { blown: ok() } } }, // EXPECT ERROR
});

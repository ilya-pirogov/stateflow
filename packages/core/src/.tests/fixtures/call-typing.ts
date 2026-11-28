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
  .variant("live", {
    initial: true,
    handlers: {
      sendPing: {
        on: "call",
        args: passedByCaller<Ws>(),
        outcomes: { pinged: ok(), nothingToSend: ignored(), refused: rejected() },
      },
    },
  })
  .variant("closed", {
    handlers: { reopen: { on: "call", args: passedByCaller<Ws>(), outcomes: { reopened: ok() } } },
  })
  .build();

export const lamp = defineState<Ws>()
  .name("lamp")
  .variant("on", { initial: true, handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok() } } } })
  .build();

// A call's ok outcome carries no data,
defineState<Ws>()
  .name("meter")
  .variant("idle", {
    initial: true,
    handlers: {
      read: { on: "call", args: passedByCaller<Ws>(), outcomes: { level: ok<Ws>() } }, // EXPECT ERROR
    },
  });
// and neither does its rejected one.
defineState<Ws>()
  .name("mint")
  .variant("idle", {
    initial: true,
    handlers: {
      mint: { on: "call", args: passedByCaller<Ws>(), outcomes: { refused: rejected<Ws>() } }, // EXPECT ERROR
    },
  });

// The implementation gets the arguments the row passes, the step's signal, and the factories of its outcomes.
sm.addHandler(socket.live.handlers.sendPing, ({ ws }, { answer, signal }) =>
  ws === "" || signal.aborted ? answer.nothingToSend() : answer.pinged(),
);
// It answers at once: a promise does not compile.
sm.addHandler(socket.live.handlers.sendPing, async (_args, { answer }) => answer.pinged()); // EXPECT ERROR
// Its factories take no data.
sm.addHandler(socket.live.handlers.sendPing, (_args, { answer }) => answer.pinged({ at: 1 })); // EXPECT ERROR

// A row of the variant calls its own call with the declared arguments.
defineFlow(socket.live, {
  signals: {
    tick: (s) => StateResult.call(socket.live.handlers.sendPing, { ws: s.ws }),
    close: (s) => socket.closed(s),
  },
});
// The arguments are the declared ones.
StateResult.call(socket.live.handlers.sendPing, { socket: "" }); // EXPECT ERROR
// A row calls only a call of its own variant.
defineFlow(socket.closed, { signals: { tick: (s) => StateResult.call(socket.live.handlers.sendPing, s) } }); // EXPECT ERROR
// A handler of another moment is no call.
StateResult.call(lamp.on.handlers.light, {}); // EXPECT ERROR
// A call's arguments are passed by its row: a builder does not compile,
defineState<Ws>()
  .name("bell")
  .variant("idle", {
    initial: true,
    handlers: { ring: { on: "call", args: (s: Ws) => ({ ws: s.ws }), outcomes: { rang: ok() } } }, // EXPECT ERROR
  });
// and another moment's arguments are built, never passed.
defineState<Ws>()
  .name("horn")
  .variant("idle", {
    initial: true,
    handlers: { blow: { on: "enter", args: passedByCaller<Ws>(), outcomes: { blown: ok() } } }, // EXPECT ERROR
  });

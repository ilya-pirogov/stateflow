// A compile fixture for flow-handlers.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no
// other line may. The comment above a marked line says why it must fail. Each case is a defineFlow call of its own on
// a small lamp, so one mistake never hides another.
import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  type HandlerRef,
  ignored,
  ok,
  passedByCaller,
  rejected,
  StateResult,
  timedOut,
} from "../..";

const tick = defineSignal("tick");
const meter = defineState<{ watts: number }>().name("meter").variant("idle", { initial: true }).build();
const lamp = defineState<{ level: number }>()
  .name("lamp")
  .signals({ tick })
  .variant("off", { initial: true })
  .variant("on")
  .variant("warming", { async: true })
  .build();

// The flows the cases below take from or register by.
const lampOn = defineFlow(lamp.on, {
  handlers: {
    shine: {
      on: "enter",
      args: (l) => ({ level: l.level }),
      outcomes: { lit: ok<{ watts: number }>("lit").row((l, { watts }) => ({ ...l, level: watts })) },
    },
    hum: {
      on: "background",
      args: (l) => ({ level: l.level }),
      outcomes: { hummed: ok<{ pitch: number }>("hummed").row((l, { pitch }) => ({ ...l, level: pitch })) },
    },
    blink: { on: "call", args: passedByCaller<{ times: number }>(), outcomes: { blinked: ok("blinked") } },
  },
});

// ===== 1. An outcome and its row =====

defineFlow(lamp.on, {
  handlers: {
    shine: {
      on: "enter",
      args: (l) => ({ level: l.level }),
      outcomes: {
        // the row reads `wats`, a field the declaration's data has not
        lit: ok<{ watts: number }>("lit").row((l, { wats }) => ({ ...l, level: wats })), // EXPECT ERROR
      },
    },
  },
});

defineFlow(lamp.on, {
  handlers: {
    // a required row is missing: lit, an enter handler's ok with data, folds into its node
    shine: { on: "enter", args: () => ({}), outcomes: { lit: ok<{ watts: number }>("lit") } }, // EXPECT ERROR
  },
});

defineFlow(lamp.on, {
  handlers: {
    // a required row is missing: broke, a background refusal, decides a step only its row can say
    hum: { on: "background", args: () => ({}), outcomes: { broke: rejected("broke") } }, // EXPECT ERROR
  },
});

defineFlow(lamp.on, {
  handlers: {
    // a row where none is allowed: done, an update handler's ok without data, folds nothing
    adjust: { on: "update", args: () => ({}), outcomes: { done: ok("done").row((l) => l) } }, // EXPECT ERROR
  },
});

defineFlow(lamp.on, {
  handlers: {
    // a row where none is allowed: an exit handler's outcome folds nothing
    cool: { on: "exit", args: () => ({}), outcomes: { cooled: ok("cooled").row((l) => l) } }, // EXPECT ERROR
  },
});

defineFlow(lamp.on, {
  handlers: {
    // a row where none is allowed: a call's outcome carries no data and folds nowhere
    flash: { on: "call", args: passedByCaller<{ n: number }>(), outcomes: { f: ok().row((l) => l) } }, // EXPECT ERROR
  },
});

const ignore = () => StateResult.ignored();

defineFlow(lamp.on, {
  handlers: {
    // a fold's row keeps its node's variant: it may not answer a StateResult
    shine: { on: "enter", args: () => ({}), outcomes: { lit: ok<{ w: number }>().row(ignore) } }, // EXPECT ERROR
  },
});

defineFlow(lamp.on, {
  handlers: {
    // only a background handler declares a timedOut
    shine: { on: "enter", args: () => ({}), outcomes: { late: timedOut(50) } }, // EXPECT ERROR
  },
});

defineFlow(lamp.warming, {
  handlers: {
    // a transition outcome's row is typed by its variant: the lamp has no prop watts
    heat: { on: "transition", args: () => ({}), outcomes: { w: ok<{ w: 1 }>().row((l) => ({ level: l.watts })) } }, // EXPECT ERROR
  },
});

defineFlow(lamp.on, {
  handlers: {
    // a transition handler only on an asynchronous variant; on is not
    heat: { on: "transition", args: (l) => ({ level: l.level }), outcomes: { heated: ok("heated") } }, // EXPECT ERROR
  },
});

// ===== 2. The refs =====

applyFlow({ lamp: { level: 0 } }, [lamp], (sm) => {
  // an implementation registered for a handler the flow does not declare
  sm.addHandler(lampOn.glow, () => ignored()); // EXPECT ERROR

  // an answer with wrong data: hummed carries a pitch, a number
  sm.addHandler(lampOn.hum, (_args, { answer }) => answer.hummed({ pitch: "high" })); // EXPECT ERROR

  // an answer under a name the handler does not declare
  sm.addHandler(lampOn.blink, (_args, { answer }) => answer.blinkd()); // EXPECT ERROR
});

// ===== 3. A row that asks for a call =====

defineFlow(lamp.on, {
  // a call of a handler that is no call: hum runs in the background
  signals: { tick: () => StateResult.call("hum", { level: 1 }) }, // EXPECT ERROR
  handlers: { hum: { on: "background", args: (l) => ({ level: l.level }), outcomes: { hummed: ok() } } },
});

defineFlow(lamp.off, {
  // a call of another variant's handler: blink is on's, and off declares none
  signals: { tick: () => StateResult.call("blink", { times: 1 }) }, // EXPECT ERROR
});

defineFlow(lamp.on, {
  // a call with wrong arguments: times is a number
  signals: { tick: () => StateResult.call("blink", { times: "twice" }) }, // EXPECT ERROR
  handlers: { blink: { on: "call", args: passedByCaller<{ times: number }>(), outcomes: { blinked: ok() } } },
});

const callsBlnk = () => StateResult.call("blnk", { times: 1 });

defineFlow(lamp.on, {
  handlers: {
    // a background row asks for a call by a name the flow does not declare (blnk): the compiler reports it at the
    // handler's key
    hum: { on: "background", args: () => ({}), outcomes: { hummed: ok().row(callsBlnk) } }, // EXPECT ERROR
    blink: { on: "call", args: passedByCaller<{ times: number }>(), outcomes: { blinked: ok() } },
  },
});

// ===== 4. Another state's outcome =====

defineFlow(meter.idle, {
  // a name the handler does not declare: shine declares lit
  takes: [{ from: () => [lampOn.shine], rows: { lt: (m) => m } }], // EXPECT ERROR
});

defineFlow(meter.idle, {
  // the data read by a field lit's declaration has not
  takes: [{ from: () => [lampOn.shine], rows: { lit: (m, { volts }) => ({ watts: volts }) } }], // EXPECT ERROR
});

defineFlow(meter.idle, {
  // the data's type is lit's: watts is a number
  takes: [{ from: () => [lampOn.shine], rows: { lit: (m, { watts }) => ({ watts: `${watts} W` }) } }], // EXPECT ERROR
});

defineFlow(meter.idle, {
  // a row of another state's outcome answers a next only: no call
  takes: [{ from: () => [lampOn.shine], rows: { lit: () => StateResult.call("blink", {}) } }], // EXPECT ERROR
});

// ===== 5. Outcomes no other state takes =====

// The handlers of another state whose outcomes the cases below try to take: only a background outcome and an enter,
// update or transition handler's ok with data reach another state; every other outcome is no row's to take.
const lampLit = defineFlow(lamp.on, {
  handlers: {
    glow: {
      on: "enter",
      args: (l) => ({ level: l.level }),
      outcomes: {
        lit: ok<{ watts: number }>("lit").row((l, { watts }) => ({ ...l, level: watts })),
        dim: ok("dim"),
        broke: rejected<{ code: number }>("broke"),
        skipped: ignored("skipped"),
      },
    },
    cool: { on: "exit", args: (l) => ({ level: l.level }), outcomes: { cooled: ok("cooled") } },
    wink: { on: "call", args: passedByCaller<{ times: number }>(), outcomes: { winked: ok("winked") } },
  },
});

defineFlow(meter.idle, {
  // dim, an enter handler's ok without data, folds nothing and reaches no other state
  takes: [{ from: () => [lampLit.glow], rows: { dim: (m) => m } }], // EXPECT ERROR
});

defineFlow(meter.idle, {
  // broke, an enter handler's refusal, reaches the failed state's failure row, not another state
  takes: [{ from: () => [lampLit.glow], rows: { broke: (m) => m } }], // EXPECT ERROR
});

defineFlow(meter.idle, {
  // skipped, an enter handler's ignored, reaches no other state
  takes: [{ from: () => [lampLit.glow], rows: { skipped: (m) => m } }], // EXPECT ERROR
});

defineFlow(meter.idle, {
  // an exit handler's outcome reaches no other state
  takes: [{ from: () => [lampLit.cool], rows: { cooled: (m) => m } }], // EXPECT ERROR
});

defineFlow(meter.idle, {
  // a call handler's outcome reaches no other state
  takes: [{ from: () => [lampLit.wink], rows: { winked: (m) => m } }], // EXPECT ERROR
});

// One row takes lit of each handler a tuple written `as const` lists, its data the union of theirs.
const glows = [lampOn.shine, lampLit.glow] as const;
defineFlow(meter.idle, { takes: [{ from: () => glows, rows: { lit: (_m, { watts }) => ({ watts }) } }] });

const listed: HandlerRef[] = [lampOn.shine];
defineFlow(meter.idle, {
  // a list typed HandlerRef[] may be empty, which would admit any name: write it in place, or as a tuple `as const`
  takes: [{ from: () => listed, rows: { lit: (m) => m } }], // EXPECT ERROR
});

defineFlow(meter.idle, {
  // an entry names at least one handler: with none, any name would compile
  takes: [{ from: () => [], rows: { anything: (m) => m } }], // EXPECT ERROR
});

/** A product's alias of what a move returns, as the player writes one. */
type Move = { level: number } | ReturnType<typeof lamp.on> | StateResult;

function moveTyped(_l: { level: number }): StateResult {
  // a function typed StateResult asks for no call: a call's type carries its name and arguments
  return StateResult.call("noSuchHandler", { wrong: true }); // EXPECT ERROR
}

function moveByAlias(_l: { level: number }): Move {
  // the same through the product's alias
  return StateResult.call("noSuchHandler", { wrong: true }); // EXPECT ERROR
}

defineFlow(lamp.on, { signals: { tick: moveTyped } });
defineFlow(lamp.off, { signals: { tick: moveByAlias } });

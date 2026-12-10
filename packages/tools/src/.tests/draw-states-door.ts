/**
 * The door draw-states.spec.ts draws. Its rows live outside the spec because drawStates reads them from a program,
 * which leaves spec files out.
 *
 * Opening is a declared transition: shut takes open to the temporary opening, and the swing ends it in open, or in
 * jammed when it fails. Jammed listens in the background until it hears the door give, or gives up after 500 ms.
 *
 * `shopDoor` is another product's state of the same name, in the same program: its open takes kick by staying, as
 * this door's open does. The gate is lowered through a helper, and its down's rows are written outside defineFlow's
 * call. The hatch shuts through a callback handed to a helper, which the program cannot follow, and opens by a row a
 * call returns. The lift goes up or down by one of two transitions, its up built by a helper; the valve keeps its own
 * instance, `valve(ctx)`. The lamp's rows answer an instance they are handed, bare or through `StateResult.ok`, and
 * one row's return type is any. The bell rings into a variant its row chooses at run time, hums by a choice of a
 * factory and a helper, and its tune may return props typed as an intersection. The shutter rolls up by a transition
 * whose next a function written in the row builds, which the row names before it calls it, and that row also writes a
 * function that nothing calls. The lever flips on by a row that counts in a `let`. The dimmer's low takes three
 * signals in place, and brighten also moves it to high. The pump primes by a transition whose temporary variant and
 * failed end are idle, the variant its row starts from. The flap's down is given to defineFlow with its rows as one
 * spread argument, and its stuck by a name typed as the bare StateVariant; its up's drop calls a name typed so, and
 * one typed as the bare StateDefinition, before it moves to down.
 */
import {
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  type InstanceOf,
  isIn,
  ok,
  rejected,
  type StateDefinition,
  StateResult,
  type StateVariant,
  threw,
  timedOut,
} from "@state-flow/core";

export const latch = defineState<{ turns: number }>().name("latch").variant("free", { initial: true }).build();

export const doorSignals = { open: defineSignal("open"), close: defineSignal("close"), kick: defineSignal("kick") };

export const door = defineState<{ bolt: InstanceOf<typeof latch>; kicks: number }>()
  .name("door")
  .signals(doorSignals)
  .facts({ knocked: defineFact("knocked") })
  .holds({ bolt: latch })
  .variant("shut", { initial: true })
  .variant("opening", { transitional: true })
  .variant("open", { async: true })
  .variant("jammed")
  .events({ opened: (before, after) => (isIn(after, "open") && !isIn(before, "open") ? {} : undefined) })
  .build();

defineFlow(door.shut, {
  signals: {
    open: (d) => StateResult.transition(door.open(d), door.opening(d), door.jammed(d)),
    kick: () => StateResult.rejected("a shut door takes no kick"),
  },
  facts: { knocked: (d) => ({ ...d }) },
});

defineFlow(door.open, {
  // When the step into shut is refused, the door jams.
  signals: { close: (d) => StateResult.ok(door.shut(d), door.jammed(d)), kick: (d) => ({ ...d, kicks: d.kicks + 1 }) },
  handlers: { swing: { on: "transition", args: () => ({}), outcomes: { swung: ok(), stuck: rejected() } } },
});

defineFlow(door.jammed, {
  signals: { kick: (d) => (d.kicks > 2 ? door.shut(d) : { ...d, kicks: d.kicks + 1 }) },
  handlers: {
    listen: {
      on: "background",
      args: () => ({}),
      outcomes: {
        heard: ok().row((d) => door.shut(d)),
        late: timedOut(500).row((d) => ({ ...d })),
        broke: threw().row((d) => ({ ...d })),
      },
    },
  },
});

const shopDoor = defineState<{ kicks: number }>()
  .name("door")
  .signals({ kick: doorSignals.kick })
  .variant("open", { initial: true })
  .build();

defineFlow(shopDoor.open, { signals: { kick: (d) => ({ ...d, kicks: d.kicks + 1 }) } });

const gateSignals = { lower: defineSignal("lower"), raise: defineSignal("raise") };

export const gate = defineState<{ height: number }>()
  .name("gate")
  .signals(gateSignals)
  .variant("up", { initial: true })
  .variant("down")
  .build();

function lowered(height: number) {
  return gate.down({ height });
}

defineFlow(gate.up, { signals: { lower: () => lowered(0) } });

const downRows = { signals: { raise: () => gate.up({ height: 1 }) } };

defineFlow(gate.down, downRows);

const hatchSignals = { shut: defineSignal("shut"), open: defineSignal("open") };

export const hatch = defineState<{ latched: boolean }>()
  .name("hatch")
  .signals(hatchSignals)
  .variant("open", { initial: true })
  .variant("shut")
  .build();

function latched<T>(then: (latched: boolean) => T): T {
  return then(true);
}

defineFlow(hatch.open, { signals: { shut: () => latched((latched) => hatch.shut({ latched })) } });

function opening() {
  return () => hatch.open({ latched: false });
}

defineFlow(hatch.shut, { signals: { open: opening() } });

const liftSignals = { call: defineSignal<{ up: boolean }>("call") };

export const lift = defineState<{ floor: number }>()
  .name("lift")
  .signals(liftSignals)
  .variant("idle", { initial: true })
  .variant("rising")
  .variant("falling")
  .variant("up")
  .variant("down")
  .variant("stuck")
  .build();

function raised(floor: number) {
  return lift.up({ floor });
}

defineFlow(lift.idle, {
  signals: {
    call: (l, { up }) =>
      up
        ? StateResult.transition(raised(l.floor + 1), lift.rising(l), lift.stuck(l))
        : StateResult.transition(lift.down(l), lift.falling(l), lift.stuck(l)),
  },
});

const valveSignals = { turn: defineSignal("turn"), hold: defineSignal("hold") };

export const valve = defineState<{ turns: number }>()
  .name("valve")
  .signals(valveSignals)
  .variant("shut", { initial: true })
  .variant("open")
  .variant("stuck")
  .build();

defineFlow(valve.shut, {
  signals: {
    turn: (v, _signal, ctx) => StateResult.transition(valve.open(v), valve(ctx), valve.stuck(v)),
    hold: (v, _signal, ctx) => StateResult.ok(valve(ctx), valve.stuck(v)),
  },
});

const lampSignals = { flick: defineSignal("flick"), dim: defineSignal("dim"), parse: defineSignal("parse") };

export const lamp = defineState<{ watts: number }>()
  .name("lamp")
  .signals(lampSignals)
  .variant("on", { initial: true })
  .build();

/** The lamp's rows, handed the instance they answer by `kept`, a parameter the program cannot follow. */
function lampRows(kept: () => InstanceOf<typeof lamp>) {
  return {
    signals: {
      flick: () => kept(),
      dim: () => StateResult.ok(kept()),
      parse: () => JSON.parse('{ "watts": 40 }'),
    },
  };
}

defineFlow(
  lamp.on,
  lampRows(() => lamp.on({ watts: 60 })),
);

const bellSignals = { ring: defineSignal("ring"), tune: defineSignal("tune"), hum: defineSignal("hum") };

type Tone = { pitch: number };
type Volume = { level: number };

export const bell = defineState<Tone & Volume>()
  .name("bell")
  .signals(bellSignals)
  .variant("quiet", { initial: true })
  .variant("loud")
  .variant("soft")
  .build();

defineFlow(bell.quiet, {
  signals: {
    ring: (b) => (b.level > 5 ? bell.loud : bell.soft)(b),
    tune: (b): (Tone & Volume) | InstanceOf<typeof bell> => (b.pitch > 0 ? bell.loud(b) : { pitch: 1, level: b.level }),
    hum: (b) => (b.level > 5 ? bell.loud : soften)(b),
  },
});

function soften(b: Tone & Volume) {
  return bell.soft(b);
}

const shutterSignals = { roll: defineSignal("roll") };

export const shutter = defineState<{ height: number }>()
  .name("shutter")
  .signals(shutterSignals)
  .variant("down", { initial: true })
  .variant("rolling", { transitional: true })
  .variant("up")
  .variant("stuck")
  .build();

defineFlow(shutter.down, {
  signals: {
    roll: (s) => {
      function rolled() {
        return shutter.up({ height: 1 });
      }
      // biome-ignore lint/correctness/noUnusedVariables: the case is a function that nothing calls, which draws nothing.
      const jammed = () => shutter.stuck(s);
      const steps = [rolled];
      return StateResult.transition(
        steps.length > 0 ? rolled() : shutter.up({ height: 0 }),
        shutter.rolling(s),
        shutter.down(s),
      );
    },
  },
});

const leverSignals = { flip: defineSignal("flip") };

export const lever = defineState<{ flips: number }>()
  .name("lever")
  .signals(leverSignals)
  .variant("off", { initial: true })
  .variant("on")
  .build();

defineFlow(lever.off, {
  signals: {
    flip: (l) => {
      let flips = l.flips;
      flips += 1;
      return lever.on({ flips });
    },
  },
});

const dimmerSignals = { dim: defineSignal("dim"), brighten: defineSignal("brighten"), blink: defineSignal("blink") };

export const dimmer = defineState<{ level: number }>()
  .name("dimmer")
  .signals(dimmerSignals)
  .variant("low", { initial: true })
  .variant("high")
  .build();

defineFlow(dimmer.low, {
  signals: {
    dim: (d) => ({ level: Math.max(0, d.level - 1) }),
    brighten: (d) => (d.level > 2 ? dimmer.high(d) : { level: d.level + 1 }),
    blink: (d) => ({ ...d }),
  },
});

const pumpSignals = { prime: defineSignal("prime"), tap: defineSignal("tap") };

export const pump = defineState<{ strokes: number }>()
  .name("pump")
  .signals(pumpSignals)
  .variant("idle", { initial: true })
  .variant("running")
  .build();

defineFlow(pump.idle, {
  signals: {
    prime: (p) => StateResult.transition(pump.running(p), pump.idle(p), pump.idle(p)),
    tap: (p) => ({ strokes: p.strokes + 1 }),
  },
});

const flapSignals = { lift: defineSignal("lift"), drop: defineSignal("drop") };

export const flap = defineState<{ angle: number }>()
  .name("flap")
  .signals(flapSignals)
  .variant("down", { initial: true })
  .variant("up")
  .variant("stuck")
  .build();

const flapDownFlow = [flap.down, { signals: { lift: () => flap.up({ angle: 90 }) } }] as const;

defineFlow(...flapDownFlow);

const anyDown: StateVariant = flap.down;
// A cast: a definition's own type does not fit the bare one.
const anyFlap = flap as unknown as StateDefinition;

defineFlow(flap.up, {
  signals: {
    drop: (f) => {
      anyDown(f);
      anyFlap(f);
      return flap.down({ angle: 0 });
    },
  },
});

const anyStuck: StateVariant = flap.stuck;

defineFlow(anyStuck, { signals: { lift: () => flap.up({ angle: 90 }) } });

// A compile fixture for consumer-declarations.spec.ts, never run: what a product's state file exports, with every
// kind of handler, a fact's row that asks for a call, events, facts and a nested state.
import {
  type Answers,
  defineFact,
  defineFlow,
  defineState,
  type Implementation,
  type InstanceOf,
  ignored,
  isIn,
  ok,
  passedByCaller,
  type Result,
  rejected,
  StateResult,
  threw,
  timedOut,
} from "../..";

export const bulb = defineState<{ watts: number }>().name("bulb").variant("cold", { initial: true }).build();

type LampProps = { level: number; spare: InstanceOf<typeof bulb> | null };

export const lamp = defineState<LampProps>()
  .name("lamp")
  .facts({ burnt: defineFact<{ at: number }>("burnt") })
  .holds({ spare: bulb })
  .variant("off", { initial: true })
  .variant("warming", { async: true })
  .variant("on")
  .events({
    moved: (_before, _after, ctx) => (ctx.key === undefined ? undefined : { key: ctx.key }),
    // The payload is the instance as isIn narrowed it.
    lit: (_before, after) => (isIn(after, "on") ? after : undefined),
  })
  .build();

// A fact's row that asks for lamp.on's call blink by name, exported so the declarations name a call's result type.
export const blinkTwice = (_l: LampProps) => StateResult.call("blink", { times: 2 });

// What a product derives from its states: the refs of the handlers a flow declares, an event's ref and an instance.
export const lampWarming = defineFlow(lamp.warming, {
  handlers: {
    heat: {
      on: "transition",
      args: (l) => ({ level: l.level }),
      outcomes: { heated: ok(), cold: rejected<{ why: string }>() },
    },
  },
});
export const lampOn = defineFlow(lamp.on, {
  facts: { burnt: blinkTwice },
  handlers: {
    shine: { on: "enter", args: (l) => ({ level: l.level }), outcomes: { lit: ok() } },
    adjust: { on: "update", args: (l, ctx) => ({ level: l.level, key: ctx.key }), outcomes: { adjusted: ok() } },
    cool: { on: "exit", args: (l) => ({ level: l.level }), outcomes: { cooled: ok() } },
    blink: { on: "call", args: passedByCaller<{ times: number }>(), outcomes: { blinked: ok() } },
    settle: { on: "commit", args: (l) => ({ level: l.level }), outcomes: { settled: ok(), skipped: ignored() } },
    hum: {
      on: "background",
      args: (l) => ({ level: l.level }),
      outcomes: {
        hummed: ok<{ pitch: number }>().row((l, { pitch }) => ({ ...l, level: pitch })),
        late: timedOut(50).row((l) => lamp.off(l)),
        broke: threw().row((l) => lamp.off(l)),
      },
    },
  },
});
export const { moved } = lamp.events;
// An instance with more members. Its type is an intersection written out, in which the instance's own type has no
// name left: its members are written one by one.
export const labelled = Object.assign(bulb.cold({ watts: 40 }), { label: "spare" });
// What a product's helpers return: an answer a factory made, which takes a commit delegate or, as a commit handler's,
// takes none, and the records a send kept of a handler. Their types are inferred, so the declarations name them.
export const heated = (answer: Answers<typeof lampWarming.heat>) => answer.heated();
export const settled = (answer: Answers<typeof lampOn.settle>) => answer.settled();
export const heatRecords = (sent: Result) => sent.outcomesOf(lampWarming.heat);
// What a product's wrapper around an implementation returns: the implementation's answer.
export const heatBy = (
  implementation: Implementation<typeof lampWarming.heat>,
  call: Parameters<Implementation<typeof lampWarming.heat>>,
) => implementation(...call);

/**
 * The states check-outcomes.spec.ts hands to checkOutcomes, which its programs import too. They live outside the spec
 * because a program leaves spec files out.
 *
 * The gate's open declares an entry handler and a background one with a timedOut and a threw; the yard holds a gate
 * and declares no handler.
 */
import { defineFlow, defineState, type InstanceOf, ok, rejected, threw, timedOut } from "@state-flow/core";

export const gate = defineState().name("gate").variant("shut", { initial: true }).variant("open").build();

export const gateOpen = defineFlow(gate.open, {
  handlers: {
    lift: { on: "enter", args: () => ({}), outcomes: { lifted: ok(), stuck: rejected() } },
    watch: {
      on: "background",
      args: () => ({}),
      // A background refusal needs a row, which says what it means for the gate: a late or a failed watch shuts it.
      outcomes: { seen: ok(), late: timedOut(100).row((g) => gate.shut(g)), broke: threw().row((g) => gate.shut(g)) },
    },
  },
});

export const yard = defineState<{ gate: InstanceOf<typeof gate> }>()
  .name("yard")
  .holds({ gate })
  .variant("lit", { initial: true })
  .build();

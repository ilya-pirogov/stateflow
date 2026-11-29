/**
 * The states check-outcomes.spec.ts hands to checkOutcomes, which its programs import too. They live outside the spec
 * because a program leaves spec files out.
 *
 * The gate has an entry handler and a background one with a timedOut; the yard holds a gate and declares no handler.
 */
import { defineState, type InstanceOf, ok, rejected, timedOut } from "@state-flow/core";

export const gate = defineState()
  .name("gate")
  .variant("shut", { initial: true })
  .variant("open", {
    handlers: {
      lift: { on: "enter", args: () => ({}), outcomes: { lifted: ok(), stuck: rejected() } },
      watch: { on: "background", args: () => ({}), outcomes: { seen: ok(), late: timedOut(100) } },
    },
  })
  .build();

export const yard = defineState<{ gate: InstanceOf<typeof gate> }>()
  .name("yard")
  .holds({ gate })
  .variant("lit", { initial: true })
  .build();

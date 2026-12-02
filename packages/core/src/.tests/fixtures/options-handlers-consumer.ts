// A compile fixture for consumer-declarations.spec.ts, never run: what a product's state file exports when its
// variants' options declare its handlers, one of every kind, and it takes a handler's ref from the variant.
import { defineState, ignored, ok, passedByCaller, rejected, timedOut } from "../..";

export const lamp = defineState<{ level: number }>()
  .name("lamp")
  .variant("off", { initial: true })
  .variant("warming", {
    async: true,
    handlers: {
      heat: {
        on: "transition",
        args: (l) => ({ level: l.level }),
        outcomes: { heated: ok(), cold: rejected<{ why: string }>("no power") },
      },
    },
  })
  .variant("on", {
    handlers: {
      shine: { on: "enter", args: (l) => ({ level: l.level }), outcomes: { lit: ok() } },
      adjust: { on: "update", args: (l, ctx) => ({ level: l.level, key: ctx.key }), outcomes: { adjusted: ok() } },
      cool: { on: "exit", args: (l) => ({ level: l.level }), outcomes: { cooled: ok() } },
      blink: { on: "call", args: passedByCaller<{ times: number }>(), outcomes: { blinked: ok() } },
      settle: { on: "commit", args: (l) => ({ level: l.level }), outcomes: { settled: ok(), skipped: ignored() } },
      hum: {
        on: "background",
        args: (l) => ({ level: l.level }),
        outcomes: { hummed: ok<{ pitch: number }>(), late: timedOut(50) },
      },
    },
  })
  .build();

export const { blink } = lamp.on.handlers;

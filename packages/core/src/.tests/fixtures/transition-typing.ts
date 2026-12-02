// A compile fixture for declared-transitions.spec.ts, never run: every line marked EXPECT ERROR must fail to compile,
// and no other line may. The comment above a marked line says why it must fail.
import { defineFlow, defineState, ok, type StateManager } from "../..";

declare const sm: StateManager;

export const job = defineState<{ url: string; size: number }>()
  .name("job")
  .variant("idle", { initial: true })
  .variant("ready", { async: true })
  .build();

export const jobReady = defineFlow(job.ready, {
  handlers: {
    load: {
      on: "transition",
      args: (j) => ({ url: j.url }),
      outcomes: { loaded: ok<{ size: number }>().row((j, { size }) => ({ ...j, size })), cached: ok() },
    },
  },
});

// A transition handler answers by a promise, with the arguments its builder makes and the transition's signal.
sm.addHandler(jobReady.load, async ({ url }, { answer, signal }) =>
  signal.aborted ? answer.cached() : answer.loaded({ size: url.length }),
);
// An outcome given at once does not compile: the transition waits for its work's promise.
sm.addHandler(jobReady.load, (_args, { answer }) => answer.cached()); // EXPECT ERROR

const p = defineState<{ n: number }>().name("probe").variant("a", { initial: true, async: true }).variant("b").build();
// A variant declared { async: true } may declare a transition handler.
defineFlow(p.a, { handlers: { h: { on: "transition", args: () => ({}), outcomes: { o: ok() } } } });
// No other may: only a declared transition's next enters a variant asynchronously.
defineFlow(p.b, { handlers: { h: { on: "transition", args: () => ({}), outcomes: { o: ok() } } } }); // EXPECT ERROR

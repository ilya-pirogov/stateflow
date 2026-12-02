import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type InstanceOf,
  lock,
  ok,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  StateResult,
  sync,
  type TransitionOptions,
} from "..";

/**
 * Several reducers may answer one signal with StateResult.transition: one temp step commits every temp, and each
 * transition then runs on its own, with its own work, timer and AbortSignal, and ends exactly as a single one does, at
 * the first refusal of its work, at its timeout, or once all its work answered, each end prepared from what committed
 * last and written to an entry of its own. done() of the send resolves once the last of them ended, to the merge of
 * their ends, and the lock's release and the queued sends wait for that too. An abort ends the transitions of the
 * pending nodes it answers at or inside, and of those its answers replace; the others go on. Definitions are made
 * inside each test, because defineFlow binds once per variant.
 */
describe("transitions declared in one dispatch", () => {
  const start = defineSignal("start");
  const stop = defineSignal("stop");
  const retry = defineSignal("retry");
  const reset = defineSignal("reset");
  const poke = defineSignal("poke");

  /** The transition handler `work` of each worker's done (see defineWorker). */
  const works = {
    job: {
      on: "transition",
      args: (s: { n: number }) => ({ n: s.n }),
      outcomes: { jobDone: ok(), jobRefused: rejected("no camera") },
    },
    aux: {
      on: "transition",
      args: (s: { n: number }) => ({ n: s.n }),
      outcomes: { auxDone: ok(), auxRefused: rejected("no camera") },
    },
  } as const;

  /** The transition handlers `work` of the producer's active and of the media's live. */
  const createWork = { on: "transition", args: () => ({}), outcomes: { created: ok() } } as const;
  const joinWork = { on: "transition", args: () => ({}), outcomes: { joined: ok() } } as const;

  /**
   * A fresh state `name` whose idle declares done (n + 1) through running, a transitional temp, with failed; done's
   * transition handler is `works[name]`, and done and failed take reset back to idle. Returns the state and the ref of
   * done's handler.
   */
  function defineWorker<N extends keyof typeof works>(name: N, options?: TransitionOptions) {
    const worker = defineState<{ n: number }>()
      .name(name)
      .signals({ start, stop, retry, reset })
      .variant("idle", { initial: true })
      .variant("running", { transitional: true })
      .variant("retrying", { transitional: true })
      .variant("done", { async: true })
      .variant("failed")
      .variant("stopped")
      .build();
    defineFlow(worker.idle, {
      signals: {
        start: (s) => StateResult.transition(worker.done({ n: s.n + 1 }), worker.running(s), worker.failed(s), options),
      },
    });
    const { work } = defineFlow(worker.done, {
      signals: { reset: () => worker.idle({ n: 0 }) },
      handlers: { work: works[name] },
    });
    defineFlow(worker.failed, { signals: { reset: () => worker.idle({ n: 0 }) } });
    return { worker, work };
  }

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  /** A work that answers its outcome `outcome` after `ms`, or, when its signal aborts first, throws the signal's reason. */
  const settling =
    <K extends string>(ms: number, outcome: K) =>
    async <O>(_args: object, { answer, signal }: { answer: Record<K, () => O>; signal: AbortSignal }): Promise<O> => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      signal.throwIfAborted();
      return answer[outcome]();
    };

  // Log entries are delivered on a microtask after the step.
  const flush = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
  };

  /** Each entry's transition mark and the nodes it changed. */
  const marks = (entries: StateFlowLogEntry[]) =>
    entries.map((entry) => [entry.transition, entry.stateChanges.map((change) => change.stateName)]);

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("each transition ends on its own", () => {
    it("two states' transitions commit their temps in one step; each ends in an entry of its own when its own work answered, in the order they answered; done() resolves once both ended, to the merge of their ends", async () => {
      const { worker: job, work: jobWork } = defineWorker("job");
      const { worker: aux, work: auxWork } = defineWorker("aux");
      const entries: StateFlowLogEntry[] = [];
      const target = { job: { n: 0 }, aux: { n: 0 } };
      applyFlow(
        target,
        [job, aux],
        (sm) => {
          sm.addHandler(jobWork, settling(20, "jobDone"));
          sm.addHandler(auxWork, settling(10, "auxDone"));
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      let ended = false;

      const r = dispatch(target, start());
      const done = r.done().then((outcome) => {
        ended = true;
        return outcome;
      });

      expect(r.kind).toBe(ResultKind.InTransition);
      expect([String(target.job), String(target.aux)]).toEqual(["job.running(n=0)", "aux.running(n=0)"]);
      await vi.advanceTimersByTimeAsync(10);
      expect([String(target.job), String(target.aux)]).toEqual(["job.running(n=0)", "aux.done(n=1)"]);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(10);
      expect([String(target.job), String(target.aux)]).toEqual(["job.done(n=1)", "aux.done(n=1)"]);
      expect((await done).kind).toBe(ResultKind.OK);
      await flush();
      expect(marks(entries)).toEqual([
        ["temp", ["job", "aux"]],
        ["final", ["aux"]],
        ["final", ["job"]],
      ]);
    });

    it("with no work, each ends inside the send, in an entry of its own, in pre-order, and the send's result is the merge of their ends", async () => {
      /** A worker whose done declares no transition handler, so its transition has no work. */
      const defineIdler = <N extends string>(name: N) => {
        const idler = defineState<{ n: number }>()
          .name(name)
          .signals({ start })
          .variant("idle", { initial: true })
          .variant("running", { transitional: true })
          .variant("done", { async: true })
          .variant("failed")
          .build();
        defineFlow(idler.idle, {
          signals: {
            start: (s) => StateResult.transition(idler.done({ n: s.n + 1 }), idler.running(s), idler.failed(s)),
          },
        });
        return idler;
      };
      const job = defineIdler("job");
      const aux = defineIdler("aux");
      const entries: StateFlowLogEntry[] = [];
      const target = { job: { n: 0 }, aux: { n: 0 } };
      applyFlow(target, [job, aux], () => {}, { logHandlers: [(entry) => entries.push(entry)] });

      const r = dispatch(target, start());

      expect(r.kind).toBe(ResultKind.OK);
      expect([String(target.job), String(target.aux)]).toEqual(["job.done(n=1)", "aux.done(n=1)"]);
      await flush();
      expect(marks(entries)).toEqual([
        ["temp", ["job", "aux"]],
        ["final", ["job"]],
        ["final", ["aux"]],
      ]);
    });

    it("a work that refuses ends its own transition at once in its failed and aborts its own signal; the other runs on to its next, and done() is the merge, the refusal", async () => {
      const { worker: job, work: jobWork } = defineWorker("job");
      const { worker: aux, work: auxWork } = defineWorker("aux");
      const signals: Record<string, AbortSignal> = {};
      const target = { job: { n: 0 }, aux: { n: 0 } };
      applyFlow(target, [job, aux], (sm) => {
        sm.addHandler(jobWork, async (_args, { answer, signal }) => {
          signals.job = signal;
          await sleep(5);
          return answer.jobRefused();
        });
        sm.addHandler(auxWork, async (args, tools) => {
          signals.aux = tools.signal;
          return settling(20, "auxDone")(args, tools);
        });
      });

      const r = dispatch(target, start());
      await vi.advanceTimersByTimeAsync(5);

      expect([String(target.job), String(target.aux)]).toEqual(["job.failed(n=0)", "aux.running(n=0)"]);
      expect([signals.job.aborted, signals.aux.aborted]).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(15);
      expect(String(target.aux)).toBe("aux.done(n=1)");
      expect(String(await r.done())).toBe("Rejected: no camera");
    });

    it("each transition times out at its own deadline, in its failed, with an Error whose code is SF035; the other is still pending then", async () => {
      const { worker: job, work: jobWork } = defineWorker("job", { timeoutMs: 100 });
      const { worker: aux, work: auxWork } = defineWorker("aux", { timeoutMs: 200 });
      const target = { job: { n: 0 }, aux: { n: 0 } };
      applyFlow(target, [job, aux], (sm) => {
        sm.addHandler(jobWork, settling(1000, "jobDone"));
        sm.addHandler(auxWork, settling(1000, "auxDone"));
      });

      const r = dispatch(target, start());
      await vi.advanceTimersByTimeAsync(100);

      expect([String(target.job), String(target.aux)]).toEqual(["job.failed(n=0)", "aux.running(n=0)"]);
      await vi.advanceTimersByTimeAsync(100);
      expect(String(target.aux)).toBe("aux.failed(n=0)");
      const outcome = await r.done();
      expect(outcome.kind).toBe(ResultKind.Error);
      expect(outcome.code).toBe("SF035");
      expect(outcome.error?.message).toContain("job did not reach job.done within 100 ms");
      expect(outcome.error?.message).toContain("aux did not reach aux.done within 200 ms");
    });

    it("a parent's and its child's transitions each end at their own end, and the parent's end keeps what the child's end committed, whichever ends first", async () => {
      for (const first of ["child", "parent"] as const) {
        const producer = defineState<{ id: string }>()
          .name("producer")
          .signals({ start })
          .variant("idle", { initial: true })
          .variant("creating", { transitional: true })
          .variant("active", { async: true })
          .variant("failed")
          .build();
        const producerActive = defineFlow(producer.active, { handlers: { work: createWork } });
        defineFlow(producer.idle, {
          signals: {
            start: (p) => StateResult.transition(producer.active(p), producer.creating(p), producer.failed(p)),
          },
        });
        const media = defineState<{ producer: InstanceOf<typeof producer> }>()
          .name("media")
          .holds({ producer })
          .signals({ start })
          .variant("idle", { initial: true })
          .variant("joining", { transitional: true })
          .variant("live", { async: true })
          .build();
        const mediaLive = defineFlow(media.live, { handlers: { work: joinWork } });
        // Each end keeps the producer, whose own reducer declares the other transition.
        defineFlow(media.idle, {
          signals: {
            start: (m) => StateResult.transition(media.live(m), media.joining(m), media.idle(m)),
          },
        });
        const entries: StateFlowLogEntry[] = [];
        const target = { media: { producer: producer.idle({ id: "cam" }) } };
        applyFlow(
          target,
          [media],
          (sm) => {
            sm.addHandler(producerActive.work, settling(first === "child" ? 10 : 20, "created"));
            sm.addHandler(mediaLive.work, settling(first === "child" ? 20 : 10, "joined"));
          },
          { logHandlers: [(entry) => entries.push(entry)] },
        );

        const r = dispatch(target, start());

        expect(String(target.media), first).toBe("media.joining(producer=producer.creating(id=cam))");
        await vi.advanceTimersByTimeAsync(10);
        expect(String(target.media), first).toBe(
          first === "child"
            ? "media.joining(producer=producer.active(id=cam))"
            : "media.live(producer=producer.creating(id=cam))",
        );
        await vi.advanceTimersByTimeAsync(10);
        expect(String(target.media), first).toBe("media.live(producer=producer.active(id=cam))");
        expect((await r.done()).kind, first).toBe(ResultKind.OK);
        await flush();
        expect(marks(entries), first).toEqual([
          ["temp", ["media", "media.producer"]],
          // The child's end rebuilds the parent around it, so its entry lists the parent too.
          ...(first === "child"
            ? [
                ["final", ["media", "media.producer"]],
                ["final", ["media"]],
              ]
            : [
                ["final", ["media"]],
                ["final", ["media", "media.producer"]],
              ]),
        ]);
      }
    });

    it("the ends without work run inside the send before any work starts, so a parent's work gets the end its child reached as its target", async () => {
      const producer = defineState<{ id: string }>()
        .name("producer")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("creating", { transitional: true })
        .variant("active")
        .variant("failed")
        .build();
      defineFlow(producer.idle, {
        signals: {
          start: (p) => StateResult.transition(producer.active(p), producer.creating(p), producer.failed(p)),
        },
      });
      const media = defineState<{ producer: InstanceOf<typeof producer> }>()
        .name("media")
        .holds({ producer })
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("joining", { transitional: true })
        .variant("live", { async: true })
        .build();
      const mediaLive = defineFlow(media.live, {
        // Its arguments are built from the node in the end's target, as the work starts.
        handlers: { work: { on: "transition", args: (m) => ({ entered: String(m) }), outcomes: { joined: ok() } } },
      });
      defineFlow(media.idle, {
        signals: {
          start: (m) => StateResult.transition(media.live(m), media.joining(m), media.idle(m)),
        },
      });
      const target = { media: { producer: producer.idle({ id: "cam" }) } };
      const targets: string[] = [];
      applyFlow(target, [media], (sm) => {
        sm.addHandler(mediaLive.work, async ({ entered }, { answer }) => {
          targets.push(entered);
          return answer.joined();
        });
      });

      const r = dispatch(target, start());

      expect(targets).toEqual(["media.live(producer=producer.active(id=cam))"]);
      expect((await r.done()).kind).toBe(ResultKind.OK);
      expect(String(target.media)).toBe("media.live(producer=producer.active(id=cam))");
    });

    it("an end inside the send does not change which other transitions have work, whether it is the parent's or the child's end", async () => {
      // The child has no work and ends inside the send; the parent's work starts.
      const workFreeProducer = defineState<{ id: string }>()
        .name("producer")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("creating", { transitional: true })
        .variant("active")
        .variant("failed")
        .build();
      defineFlow(workFreeProducer.idle, {
        signals: {
          start: (p) =>
            StateResult.transition(
              workFreeProducer.active(p),
              workFreeProducer.creating(p),
              workFreeProducer.failed(p),
            ),
        },
      });
      const workingMedia = defineState<{ producer: InstanceOf<typeof workFreeProducer> }>()
        .name("media")
        .holds({ producer: workFreeProducer })
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("joining", { transitional: true })
        .variant("live", { async: true })
        .build();
      const workingMediaLive = defineFlow(workingMedia.live, { handlers: { work: joinWork } });
      defineFlow(workingMedia.idle, {
        signals: {
          start: (m) => StateResult.transition(workingMedia.live(m), workingMedia.joining(m), workingMedia.idle(m)),
        },
      });
      const childEnds = { media: { producer: workFreeProducer.idle({ id: "cam" }) } };
      let joins = 0;
      applyFlow(childEnds, [workingMedia], (sm) => {
        sm.addHandler(workingMediaLive.work, async (args, tools) => {
          joins += 1;
          return settling(10, "joined")(args, tools);
        });
      });

      // The parent has no work and ends inside the send; the child's work starts.
      const workingProducer = defineState<{ id: string }>()
        .name("producer")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("creating", { transitional: true })
        .variant("active", { async: true })
        .variant("failed")
        .build();
      const workingProducerActive = defineFlow(workingProducer.active, { handlers: { work: createWork } });
      defineFlow(workingProducer.idle, {
        signals: {
          start: (p) =>
            StateResult.transition(workingProducer.active(p), workingProducer.creating(p), workingProducer.failed(p)),
        },
      });
      const workFreeMedia = defineState<{ producer: InstanceOf<typeof workingProducer> }>()
        .name("media")
        .holds({ producer: workingProducer })
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("joining", { transitional: true })
        // Asynchronous, but with no transition handler: still no work.
        .variant("live", { async: true })
        .build();
      defineFlow(workFreeMedia.idle, {
        signals: {
          start: (m) => StateResult.transition(workFreeMedia.live(m), workFreeMedia.joining(m), workFreeMedia.idle(m)),
        },
      });
      const parentEnds = { media: { producer: workingProducer.idle({ id: "cam" }) } };
      let creates = 0;
      applyFlow(parentEnds, [workFreeMedia], (sm) => {
        sm.addHandler(workingProducerActive.work, async (args, tools) => {
          creates += 1;
          return settling(10, "created")(args, tools);
        });
      });

      const childFirst = dispatch(childEnds, start());
      const parentFirst = dispatch(parentEnds, start());

      expect(String(childEnds.media)).toBe("media.joining(producer=producer.active(id=cam))");
      expect(String(parentEnds.media)).toBe("media.live(producer=producer.creating(id=cam))");
      expect([joins, creates]).toEqual([1, 1]);
      await vi.advanceTimersByTimeAsync(10);
      expect((await childFirst.done()).kind).toBe(ResultKind.OK);
      expect((await parentFirst.done()).kind).toBe(ResultKind.OK);
      expect(String(childEnds.media)).toBe("media.live(producer=producer.active(id=cam))");
      expect(String(parentEnds.media)).toBe("media.live(producer=producer.active(id=cam))");
      expect([joins, creates]).toEqual([1, 1]);
    });

    it("an end step whose other states' answers would replace the node of a transition still pending is refused, and its transition goes to its failed (SF031); the pending one ends at its own end", async () => {
      const job = defineState<{ n: number }>()
        .name("job")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running", { transitional: true })
        .variant("done", { async: true })
        .variant("failed")
        .build();
      defineFlow(job.idle, {
        signals: {
          start: (s) => StateResult.transition(job.done(s), job.running(s), job.failed(s)),
        },
      });
      const jobDone = defineFlow(job.done, {
        handlers: {
          work: {
            on: "transition",
            args: () => ({}),
            outcomes: { made: ok<{ n: number }>().row((s, { n }) => ({ ...s, n })) },
          },
        },
      });
      const { worker: aux, work: auxWork } = defineWorker("aux");
      // aux's temp takes job's result by moving aux elsewhere, while aux's own transition is pending.
      defineFlow(aux.running, { takes: [{ from: () => [jobDone.work], rows: { made: (s) => aux.stopped(s) } }] });
      const target = { job: { n: 0 }, aux: { n: 0 } };
      applyFlow(target, [job, aux], (sm) => {
        sm.addHandler(jobDone.work, async (_args, { answer }) => {
          await sleep(5);
          return answer.made({ n: 7 });
        });
        sm.addHandler(auxWork, settling(20, "auxDone"));
      });

      const r = dispatch(target, start());
      await vi.advanceTimersByTimeAsync(5);

      expect([String(target.job), String(target.aux)]).toEqual(["job.failed(n=0)", "aux.running(n=0)"]);
      await vi.advanceTimersByTimeAsync(15);
      expect(String(target.aux)).toBe("aux.done(n=1)");
      const outcome = await r.done();
      expect(outcome.kind).toBe(ResultKind.Error);
      expect(outcome.code).toBe("SF031");
      expect(outcome.error?.message).toContain(
        "aux: the row made of aux.running answered for a node the transition of aux decides at its next or failed",
      );
    });
  });

  describe("the abort", () => {
    it("answered by one of two temps, it ends that transition only: its work's signal aborts, the abort's step commits once that work settled, and the other runs on to its own end", async () => {
      const { worker: job, work: jobWork } = defineWorker("job");
      const { worker: aux, work: auxWork } = defineWorker("aux");
      defineFlow(job.running, { signals: { stop: (s) => job.stopped(s) } });
      const signals: Record<string, AbortSignal> = {};
      const entries: StateFlowLogEntry[] = [];
      const target = { job: { n: 0 }, aux: { n: 0 } };
      applyFlow(
        target,
        [job, aux],
        (sm) => {
          sm.addHandler(jobWork, async (args, tools) => {
            signals.job = tools.signal;
            return settling(1000, "jobDone")(args, tools);
          });
          sm.addHandler(auxWork, async (args, tools) => {
            signals.aux = tools.signal;
            return settling(20, "auxDone")(args, tools);
          });
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const send = await lock(target);
      const original = send(start());

      const aborting = send(stop(), { abort: true });
      await flush();

      expect(aborting.kind).toBe(ResultKind.InTransition);
      expect((await aborting.done()).kind).toBe(ResultKind.OK);
      expect([String(target.job), String(target.aux)]).toEqual(["job.stopped(n=0)", "aux.running(n=0)"]);
      expect([signals.job.aborted, signals.aux.aborted]).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(20);
      expect(String(target.aux)).toBe("aux.done(n=1)");
      expect(String(await original.done())).toBe("Rejected: aborted by stop");
      await send[Symbol.asyncDispose]();
      await flush();
      expect(entries.map((entry) => [entry.signal, entry.transition, entry.aborted])).toEqual([
        ["start{}", "temp", undefined],
        ["stop{}", undefined, ["job"]],
        ["start{}", "final", undefined],
      ]);
    });

    it("answered by both temps, it ends both, and its entry lists both paths in pre-order", async () => {
      const { worker: job, work: jobWork } = defineWorker("job");
      const { worker: aux, work: auxWork } = defineWorker("aux");
      defineFlow(job.running, { signals: { stop: (s) => job.stopped(s) } });
      defineFlow(aux.running, { signals: { stop: (s) => aux.stopped(s) } });
      const entries: StateFlowLogEntry[] = [];
      const target = { job: { n: 0 }, aux: { n: 0 } };
      applyFlow(
        target,
        [job, aux],
        (sm) => {
          sm.addHandler(jobWork, settling(1000, "jobDone"));
          sm.addHandler(auxWork, settling(1000, "auxDone"));
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const send = await lock(target);
      const original = send(start());

      const aborting = send(stop(), { abort: true });
      await flush();

      expect((await aborting.done()).kind).toBe(ResultKind.OK);
      expect([String(target.job), String(target.aux)]).toEqual(["job.stopped(n=0)", "aux.stopped(n=0)"]);
      expect(String(await original.done())).toBe("Rejected: aborted by stop");
      await send[Symbol.asyncDispose]();
      await flush();
      expect(entries[1].aborted).toEqual(["job", "aux"]);
    });

    it("answered inside a child's temp, it ends the child's transition only: the parent, whose own temp has no row for it, stays pending, and its end keeps the abort's step", async () => {
      const producer = defineState<{ id: string }>()
        .name("producer")
        .signals({ start, stop })
        .variant("idle", { initial: true })
        .variant("creating", { transitional: true })
        .variant("active", { async: true })
        .variant("failed")
        .variant("closed")
        .build();
      const producerActive = defineFlow(producer.active, { handlers: { work: createWork } });
      defineFlow(producer.idle, {
        signals: {
          start: (p) => StateResult.transition(producer.active(p), producer.creating(p), producer.failed(p)),
        },
      });
      defineFlow(producer.creating, { signals: { stop: (p) => producer.closed(p) } });
      const media = defineState<{ producer: InstanceOf<typeof producer> }>()
        .name("media")
        .holds({ producer })
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("joining", { transitional: true })
        .variant("live", { async: true })
        .build();
      const mediaLive = defineFlow(media.live, { handlers: { work: joinWork } });
      defineFlow(media.idle, {
        signals: {
          start: (m) => StateResult.transition(media.live(m), media.joining(m), media.idle(m)),
        },
      });
      const entries: StateFlowLogEntry[] = [];
      const target = { media: { producer: producer.idle({ id: "cam" }) } };
      applyFlow(
        target,
        [media],
        (sm) => {
          sm.addHandler(mediaLive.work, settling(20, "joined"));
          sm.addHandler(producerActive.work, settling(1000, "created"));
        },
        { logHandlers: [(entry) => entries.push(entry)] },
      );
      const send = await lock(target);
      const original = send(start());

      const aborting = send(stop(), { abort: true });
      await flush();

      expect((await aborting.done()).kind).toBe(ResultKind.OK);
      expect(String(target.media)).toBe("media.joining(producer=producer.closed(id=cam))");
      await vi.advanceTimersByTimeAsync(20);
      expect(String(target.media)).toBe("media.live(producer=producer.closed(id=cam))");
      expect(String(await original.done())).toBe("Rejected: aborted by stop");
      await send[Symbol.asyncDispose]();
      await flush();
      expect(entries[1].aborted).toEqual(["media.producer"]);
    });

    it("answered by no pending node, it is refused (SF098) and every transition continues", async () => {
      const { worker: job, work: jobWork } = defineWorker("job");
      const { worker: aux, work: auxWork } = defineWorker("aux");
      const lamp = defineState<{ n: number }>()
        .name("lamp")
        .signals({ poke })
        .variant("on", { initial: true })
        .variant("off")
        .build();
      defineFlow(lamp.on, { signals: { poke: (s) => lamp.off(s) } });
      const target = { job: { n: 0 }, aux: { n: 0 }, lamp: { n: 0 } };
      applyFlow(target, [job, aux, lamp], (sm) => {
        sm.addHandler(jobWork, settling(10, "jobDone"));
        sm.addHandler(auxWork, settling(10, "auxDone"));
      });
      const send = await lock(target);
      const original = send(start());

      const r = send(poke(), { abort: true });

      expect(r.kind).toBe(ResultKind.Rejected);
      expect(r.code).toBe("SF098");
      expect(r.message).toBe("poke answers for none of the pending transitions; they continue");
      expect(String(target.lamp)).toBe("lamp.on(n=0)");
      await vi.advanceTimersByTimeAsync(10);
      expect((await original.done()).kind).toBe(ResultKind.OK);
      expect([String(target.job), String(target.aux)]).toEqual(["job.done(n=1)", "aux.done(n=1)"]);
      await send[Symbol.asyncDispose]();
    });

    it("whose answer replaces the node of a pending transition, it ends that transition too, as it ends a single one whose node a parent's answer replaces", async () => {
      for (const withJob of [false, true]) {
        const { worker: job, work: jobWork } = defineWorker("job");
        defineFlow(job.running, { signals: { stop: (s) => job.stopped(s) } });
        const producer = defineState<{ id: string }>()
          .name("producer")
          .signals({ start })
          .variant("idle", { initial: true })
          .variant("creating", { transitional: true })
          .variant("active", { async: true })
          .variant("failed")
          .build();
        const producerActive = defineFlow(producer.active, { handlers: { work: createWork } });
        defineFlow(producer.idle, {
          signals: {
            start: (p) => StateResult.transition(producer.active(p), producer.creating(p), producer.failed(p)),
          },
        });
        const media = defineState<{ producer: InstanceOf<typeof producer> }>()
          .name("media")
          .holds({ producer })
          .signals({ stop })
          .variant("idle", { initial: true })
          .build();
        // A new producer in place of the one whose transition is pending; the producer's temp has no row for stop.
        defineFlow(media.idle, { signals: { stop: () => media.idle({ producer: producer.idle({ id: "mic" }) }) } });
        const entries: StateFlowLogEntry[] = [];
        // Without job's transition, stopped has no row for start: the producer's is the only one.
        const target = { job: { n: 0 }, media: { producer: producer.idle({ id: "cam" }) } };
        applyFlow(
          target,
          [job, media],
          (sm) => {
            sm.addHandler(jobWork, settling(10, "jobDone"));
            sm.addHandler(producerActive.work, settling(10, "created"));
          },
          {
            logHandlers: [(entry) => entries.push(entry)],
            ...(withJob ? {} : { start: { job: job.stopped({ n: 0 }) } }),
          },
        );
        const send = await lock(target);
        const original = send(start());

        const aborting = send(stop(), { abort: true });
        await flush();

        expect((await aborting.done()).kind, String(withJob)).toBe(ResultKind.OK);
        expect(String(target.media)).toBe("media.idle(producer=producer.idle(id=mic))");
        expect(String(await original.done())).toBe("Rejected: aborted by stop");
        await send[Symbol.asyncDispose]();
        await flush();
        expect(entries[1].aborted).toEqual(withJob ? ["job", "media.producer"] : ["media.producer"]);
      }
    });

    it("while it waits, an end of a transition it leaves pending may not decide a node its answers decide: that end is refused (SF099) and goes to its failed, and the abort's step then commits as planned", async () => {
      const { worker: job, work: jobWork } = defineWorker("job");
      defineFlow(job.running, { signals: { stop: (s) => job.stopped(s) } });
      const aux = defineState<{ n: number }>()
        .name("aux")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("running", { transitional: true })
        .variant("done", { async: true })
        .variant("failed")
        .build();
      defineFlow(aux.idle, {
        signals: {
          start: (s) => StateResult.transition(aux.done(s), aux.running(s), aux.failed(s)),
        },
      });
      const auxDone = defineFlow(aux.done, {
        handlers: {
          work: {
            on: "transition",
            args: () => ({}),
            outcomes: { made: ok<{ n: number }>().row((s, { n }) => ({ ...s, n })) },
          },
        },
      });
      const lamp = defineState<{ n: number }>()
        .name("lamp")
        .signals({ stop })
        .variant("on", { initial: true })
        .variant("dim")
        .variant("off")
        .build();
      // The abort turns the lamp off; aux's result would dim it.
      defineFlow(lamp.on, {
        signals: { stop: (s) => lamp.off(s) },
        takes: [{ from: () => [auxDone.work], rows: { made: (s) => lamp.dim(s) } }],
      });
      const target = { job: { n: 0 }, aux: { n: 0 }, lamp: { n: 0 } };
      applyFlow(target, [job, aux, lamp], (sm) => {
        // Settles OK whatever its signal does.
        sm.addHandler(jobWork, async (_args, { answer }) => {
          await sleep(100);
          return answer.jobDone();
        });
        sm.addHandler(auxDone.work, async (_args, { answer }) => {
          await sleep(10);
          return answer.made({ n: 7 });
        });
      });
      const send = await lock(target);
      const original = send(start());

      const aborting = send(stop(), { abort: true });
      await vi.advanceTimersByTimeAsync(10);

      expect([String(target.aux), String(target.lamp)]).toEqual(["aux.failed(n=0)", "lamp.on(n=0)"]);
      await vi.advanceTimersByTimeAsync(90);
      expect((await aborting.done()).kind).toBe(ResultKind.OK);
      expect([String(target.job), String(target.lamp)]).toEqual(["job.stopped(n=0)", "lamp.off(n=0)"]);
      const outcome = await original.done();
      expect(outcome.kind).toBe(ResultKind.Error);
      expect(outcome.error?.message).toContain(
        "lamp: the row made of lamp.on answered for a node the waiting abort decides at lamp; two answers would decide one state [SF099]",
      );
      await send[Symbol.asyncDispose]();
    });

    it("whose rows declare a transition: it joins the transitions still pending, the abort's done() resolves to its end, and the holder's release and sync() wait for every one of them", async () => {
      const { worker: job, work: jobWork } = defineWorker("job");
      const { worker: aux, work: auxWork } = defineWorker("aux");
      defineFlow(job.running, {
        signals: {
          retry: (s) => StateResult.transition(job.done({ n: s.n + 10 }), job.retrying(s), job.failed(s)),
        },
      });
      const target = { job: { n: 0 }, aux: { n: 0 } };
      applyFlow(target, [job, aux], (sm) => {
        // The retry's work, into done(n=10), takes 30 ms; the first, into done(n=1), honours the abort.
        sm.addHandler(jobWork, async (args, tools) => settling(args.n === 10 ? 30 : 1000, "jobDone")(args, tools));
        sm.addHandler(auxWork, settling(50, "auxDone"));
      });
      const holder = await lock(target);
      const original = holder(start());

      const aborting = holder(retry(), { abort: true });
      let released = false;
      const releasing = holder[Symbol.asyncDispose]().then(() => {
        released = true;
      });
      let synced = false;
      const syncing = sync(target).then(() => {
        synced = true;
      });
      await flush();

      expect([String(target.job), String(target.aux)]).toEqual(["job.retrying(n=0)", "aux.running(n=0)"]);
      await vi.advanceTimersByTimeAsync(30);
      expect(String(target.job)).toBe("job.done(n=10)");
      expect((await aborting.done()).kind).toBe(ResultKind.OK);
      expect([released, synced]).toEqual([false, false]);
      await vi.advanceTimersByTimeAsync(20);
      await Promise.all([releasing, syncing]);
      expect(String(target.aux)).toBe("aux.done(n=1)");
      expect(String(await original.done())).toBe("Rejected: aborted by retry");
    });

    it("a transition it leaves pending may end while it waits for the work it aborts; its step is then prepared from what that end committed, so a parent's answer keeps the child's end", async () => {
      const producer = defineState<{ id: string }>()
        .name("producer")
        .signals({ start })
        .variant("idle", { initial: true })
        .variant("creating", { transitional: true })
        .variant("active", { async: true })
        .variant("failed")
        .build();
      const producerActive = defineFlow(producer.active, { handlers: { work: createWork } });
      defineFlow(producer.idle, {
        signals: {
          start: (p) => StateResult.transition(producer.active(p), producer.creating(p), producer.failed(p)),
        },
      });
      const media = defineState<{ producer: InstanceOf<typeof producer> }>()
        .name("media")
        .holds({ producer })
        .signals({ start, stop })
        .variant("idle", { initial: true })
        .variant("joining", { transitional: true })
        .variant("live", { async: true })
        .build();
      const mediaLive = defineFlow(media.live, { handlers: { work: joinWork } });
      defineFlow(media.idle, {
        signals: {
          start: (m) => StateResult.transition(media.live(m), media.joining(m), media.idle(m)),
        },
      });
      // The abort keeps the producer, whose temp has no row for stop: its transition stays pending.
      defineFlow(media.joining, { signals: { stop: (m) => media.idle(m) } });
      const target = { media: { producer: producer.idle({ id: "cam" }) } };
      applyFlow(target, [media], (sm) => {
        // Settles OK whatever its signal does.
        sm.addHandler(mediaLive.work, async (_args, { answer }) => {
          await sleep(100);
          return answer.joined();
        });
        sm.addHandler(producerActive.work, settling(10, "created"));
      });
      const send = await lock(target);
      const original = send(start());

      // The abort's answers are kept from when it was accepted, and no reducer runs again. That holds because what
      // commits during the wait changes an answer's node only below it:
      // - Each end that commits changes only its own node. The abort's answers keep that node, or they would have
      //   answered for its transition (answeredBy in abort.ts).
      // - The other states' answers in those ends may not decide a node the abort's answers decide. Such an end is
      //   refused (SF099), as the case "while it waits, an end of a transition it leaves pending may not decide a node
      //   its answers decide ..." above shows.
      // So media stands as stop's reducer saw it but for the producer's end below it, which media.idle keeps.
      const aborting = send(stop(), { abort: true });
      await vi.advanceTimersByTimeAsync(10);

      expect(String(target.media)).toBe("media.joining(producer=producer.active(id=cam))");
      await vi.advanceTimersByTimeAsync(90);
      expect((await aborting.done()).kind).toBe(ResultKind.OK);
      expect(String(target.media)).toBe("media.idle(producer=producer.active(id=cam))");
      expect(String(await original.done())).toBe("Rejected: aborted by stop");
      await send[Symbol.asyncDispose]();
    });
  });

  describe("the lock", () => {
    it("its release waits for the last end, and the sends queued meanwhile are reduced in order after it", async () => {
      const { worker: job, work: jobWork } = defineWorker("job");
      const { worker: aux, work: auxWork } = defineWorker("aux");
      const target = { job: { n: 0 }, aux: { n: 0 } };
      applyFlow(target, [job, aux], (sm) => {
        sm.addHandler(jobWork, settling(20, "jobDone"));
        sm.addHandler(auxWork, settling(10, "auxDone"));
      });
      const send = await lock(target);
      send(start());
      const resetting = send(reset());
      let released = false;
      const releasing = send[Symbol.asyncDispose]().then(() => {
        released = true;
      });

      await vi.advanceTimersByTimeAsync(10);

      // aux ended, but job is pending: the queued reset waits, and so does the release.
      expect([String(target.job), String(target.aux)]).toEqual(["job.running(n=0)", "aux.done(n=1)"]);
      expect(released).toBe(false);
      await vi.advanceTimersByTimeAsync(10);
      await releasing;
      expect((await resetting.done()).kind).toBe(ResultKind.OK);
      expect([String(target.job), String(target.aux)]).toEqual(["job.idle(n=0)", "aux.idle(n=0)"]);
    });
  });
});

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  addFlowTap,
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type Items,
  ignored,
  lock,
  ok,
  passedByCaller,
  ResultKind,
  rejected,
  type StateFlowLogEntry,
  type StateManager,
  StateResult,
  stateVar,
} from "..";
import errorCodes from "../error-codes.json";

/**
 * The call: a variant's defineFlow declares a handler `on: "call"` with `args: passedByCaller<A>()`, and a row of the
 * variant answers `StateResult.call(name, args)` with the handler's name. The node keeps its instance; the call runs in
 * the step, after the enter handlers, with the arguments the row passed and the step's AbortSignal. Its outcomes carry
 * no data, so it folds nothing; a rejected one refuses the step. Definitions are made inside each test, because
 * defineFlow binds once per variant.
 */
describe("the call", () => {
  const tick = defineSignal("tick");
  const switchOn = defineSignal("switchOn");
  const hold = defineSignal("hold");

  // Log entries are delivered after the dispatch returns.
  const delivered = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const variantOf = (instance: object): string => String(stateVar(instance));
  const suffix = (code: string): string => ` [${code}] ${(errorCodes as Record<string, { fix: string }>)[code].fix}`;

  /** A state `name` whose live variant declares the call beep, which its tick row asks for by name with the node's id. */
  function defineCaller<N extends string>(name: N) {
    const caller = defineState<{ id: string }>()
      .name(name)
      .signals({ tick })
      .variant("live", { initial: true })
      .build();
    const callerLive = defineFlow(caller.live, {
      signals: { tick: (s) => StateResult.call("beep", { id: s.id }) },
      handlers: {
        beep: {
          on: "call",
          args: passedByCaller<{ id: string }>(),
          outcomes: { beeped: ok(), quiet: ignored("nothing to send"), refused: rejected("no route") },
        },
      },
    });
    return { caller, callerLive };
  }

  /** A lamp: tick and switchOn move off to on, naming broken its failed; on's enter handler light answers lit, whose
   * level its row folds; broken keeps the name of the outcome that refused the step. */
  function defineLamp() {
    const lamp = defineState<{ level: number; outcome: string | null }>()
      .name("lamp")
      .signals({ tick, switchOn })
      .variant("off", { initial: true })
      .variant("on")
      .variant("broken")
      .build();
    defineFlow(lamp.off, {
      signals: {
        tick: (l) => StateResult.ok(lamp.on(l), lamp.broken(l)),
        switchOn: (l) => StateResult.ok(lamp.on(l), lamp.broken(l)),
      },
    });
    const lampOn = defineFlow(lamp.on, {
      handlers: {
        light: {
          on: "enter",
          args: () => ({}),
          outcomes: { lit: ok<{ level: number }>().row((l, { level }) => ({ ...l, level })) },
        },
      },
    });
    defineFlow(lamp.broken, { failure: (l, { outcome }) => ({ ...l, outcome: outcome ?? null }) });
    return { lamp, lampOn };
  }

  function apply<T extends object>(target: T, states: object[], setup: (sm: StateManager) => void) {
    const entries: StateFlowLogEntry[] = [];
    applyFlow(target as never, states as never, setup, { logHandlers: [(entry) => entries.push(entry)] });
    return entries;
  }

  it("a call leaves its node as it is, and runs in the step with the arguments its row passed and the step's AbortSignal", () => {
    const { caller, callerLive } = defineCaller("socket");
    const target = { socket: { id: "s1" } };
    const seen: Array<[unknown, AbortSignal]> = [];
    apply(target, [caller], (sm) => {
      sm.addHandler(callerLive.beep, (args, { answer, signal }) => {
        seen.push([args, signal]);
        return answer.beeped();
      });
    });
    const before = target.socket;

    dispatch(target, tick());

    expect(target.socket).toBe(before);
    expect(seen.map(([args]) => args)).toEqual([{ id: "s1" }]);
    expect(seen[0][1].aborted).toBe(false);
  });

  it("a dispatch whose answers are calls only is OK, and its step commits nothing", async () => {
    const { caller, callerLive } = defineCaller("socket");
    const target = { socket: { id: "s1" } };
    const entries = apply(target, [caller], (sm) => {
      sm.addHandler(callerLive.beep, (_args, { answer }) => answer.beeped());
    });

    expect(dispatch(target, tick()).kind).toBe(ResultKind.OK);

    await delivered();
    expect(entries[0]).toMatchObject({ stateChanges: [], finalResult: "OK" });
  });

  it("the calls run after the step's enter handlers, in the order the rows answered: pre-order, the states in the flow's order", () => {
    const { caller, callerLive } = defineCaller("bell");
    const room = defineState<{ bells: Items<typeof caller> }>()
      .name("room")
      .holds({ bells: caller })
      .variant("quiet", { initial: true })
      .build();
    const { lamp, lampOn } = defineLamp();
    const bells = caller
      .items()
      .with("a", caller.live({ id: "a" }))
      .with("b", caller.live({ id: "b" }));
    const target = { room: { bells }, lamp: { level: 0, outcome: null } };
    const order: string[] = [];
    apply(target, [room, lamp], (sm) => {
      sm.addHandler(callerLive.beep, ({ id }, { answer }) => {
        order.push(`beep ${id}`);
        return answer.beeped();
      });
      sm.addHandler(lampOn.light, (_args, { answer }) => {
        order.push("light");
        return answer.lit({ level: 1 });
      });
    });

    expect(dispatch(target, tick()).kind).toBe(ResultKind.OK);

    expect(order).toEqual(["light", "beep a", "beep b"]);
    expect(variantOf(target.lamp)).toBe("lamp.on");
  });

  it("a call's outcome folds nowhere: it is logged as a call's handler result, told to the taps, and reported by outcomesOf", async () => {
    const { caller, callerLive } = defineCaller("socket");
    const target = { socket: { id: "s1" } };
    const entries = apply(target, [caller], (sm) => {
      sm.addHandler(callerLive.beep, (_args, { answer }) => answer.quiet());
    });
    const told: Array<[string, string, string]> = [];
    const removeTap = addFlowTap({
      dispatched() {},
      handled(_target, kind, call, result) {
        told.push([kind, call.name, String(result)]);
      },
      ended() {},
    });

    const result = dispatch(target, tick());
    removeTap();

    expect(result.outcomesOf(callerLive.beep)).toEqual([
      {
        handler: "socket.live.beep",
        path: "socket",
        kind: "ignored",
        name: "quiet",
        reason: "nothing to send",
        data: undefined,
      },
    ]);
    expect(told).toEqual([["call", "socket", "Ignored(quiet): nothing to send"]]);
    await delivered();
    expect(entries[0].handlerResults).toEqual([
      { type: "call", handlerName: "socket.live.beep", stateName: "socket", result: "Ignored(quiet): nothing to send" },
    ]);
  });

  it("a rejected call refuses the step and runs once: its node stays, the lamp, whose answer named broken as its failed, goes there, and the failed step's failure row gets the outcome's name", () => {
    const { lamp, lampOn } = defineLamp();
    const { caller, callerLive } = defineCaller("socket");
    const target = { lamp: { level: 0, outcome: null }, socket: { id: "s1" } };
    const signals: AbortSignal[] = [];
    apply(target, [lamp, caller], (sm) => {
      sm.addHandler(lampOn.light, (_args, { answer }) => answer.lit({ level: 1 }));
      sm.addHandler(callerLive.beep, (_args, { answer, signal }) => {
        signals.push(signal);
        return answer.refused();
      });
    });
    const socketBefore = target.socket;

    const result = dispatch(target, tick());

    expect(result.kind).toBe(ResultKind.Rejected);
    expect(result.message).toBe("no route");
    expect(target.socket).toBe(socketBefore);
    expect([variantOf(target.lamp), target.lamp.outcome]).toEqual(["lamp.broken", "refused"]);
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it("a call's outcome carries commit delegates: they run once its step commits, in the order of the calls, and a step that another call refuses drops them", () => {
    const { caller, callerLive } = defineCaller("bell");
    const room = defineState<{ bells: Items<typeof caller> }>()
      .name("room")
      .holds({ bells: caller })
      .variant("quiet", { initial: true })
      .build();
    const bells = caller
      .items()
      .with("a", caller.live({ id: "a" }))
      .with("b", caller.live({ id: "b" }));
    const target = { room: { bells } };
    const ran: string[] = [];
    let bRefuses = true;
    apply(target, [room], (sm) => {
      sm.addHandler(callerLive.beep, ({ id }, { answer }) =>
        id === "b" && bRefuses ? answer.refused() : answer.beeped().onCommit(() => ran.push(id)),
      );
    });

    expect(dispatch(target, tick()).kind).toBe(ResultKind.Rejected);
    expect(ran).toEqual([]);

    bRefuses = false;
    expect(dispatch(target, tick()).kind).toBe(ResultKind.OK);
    expect(ran).toEqual(["a", "b"]);
  });

  it("a row of another state's outcome that answers a call is an Error that refuses the step (SF056)", () => {
    const { lamp, lampOn } = defineLamp();
    const socket = defineState<{ id: string }>()
      .name("socket")
      .signals({ tick })
      .variant("live", { initial: true })
      .build();
    const socketLive = defineFlow(socket.live, {
      handlers: { beep: { on: "call", args: passedByCaller<{ id: string }>(), outcomes: { beeped: ok() } } },
      takes: [
        {
          from: () => [lampOn.light],
          // Cast: the type of a row that takes another state's outcome refuses a call, as the engine does.
          rows: { lit: (s) => StateResult.call("beep", { id: s.id }) as StateResult },
        },
      ],
    });
    const target = { lamp: { level: 0, outcome: null }, socket: { id: "s1" } };
    let beeped = false;
    apply(target, [lamp, socket], (sm) => {
      sm.addHandler(lampOn.light, (_args, { answer }) => answer.lit({ level: 1 }));
      sm.addHandler(socketLive.beep, (_args, { answer }) => {
        beeped = true;
        return answer.beeped();
      });
    });

    const result = dispatch(target, switchOn());

    expect(result.kind).toBe(ResultKind.Error);
    expect(result.error?.message).toBe(
      `socket: the row lit of socket.live returned a call; it answers with next only${suffix("SF056")}`,
    );
    expect(beeped).toBe(false);
    expect(variantOf(target.lamp)).toBe("lamp.broken");
  });

  it("the row of a background handler's outcome may answer a call, which runs in that outcome's step", async () => {
    const socket = defineState<{ id: string }>()
      .name("socket")
      .signals({ tick })
      .variant("idle", { initial: true })
      .variant("live")
      .build();
    defineFlow(socket.idle, { signals: { tick: (s) => socket.live(s) } });
    const socketLive = defineFlow(socket.live, {
      handlers: {
        listen: {
          on: "background",
          args: () => ({}),
          outcomes: { heard: ok().row((s) => StateResult.call("beep", { id: s.id })) },
        },
        beep: { on: "call", args: passedByCaller<{ id: string }>(), outcomes: { beeped: ok() } },
      },
    });
    const target = { socket: { id: "s1" } };
    const beeped: unknown[] = [];
    apply(target, [socket], (sm) => {
      sm.addHandler(socketLive.listen, async (_args, { answer }) => answer.heard());
      sm.addHandler(socketLive.beep, (args, { answer }) => {
        beeped.push(args);
        return answer.beeped();
      });
    });

    const done = await dispatch(target, tick()).done();

    expect(done.kind).toBe(ResultKind.OK);
    expect(beeped).toEqual([{ id: "s1" }]);
    expect(variantOf(target.socket)).toBe("socket.live");
  });

  it("an abort whose answers are calls only changes nothing, so it is refused and its call does not run (SF037)", async () => {
    const job = defineState<{ n: number }>()
      .name("job")
      .signals({ tick, hold })
      .variant("idle", { initial: true })
      .variant("waiting")
      .variant("done", { async: true })
      .variant("failed")
      .build();
    defineFlow(job.idle, {
      signals: {
        hold: (s) => StateResult.transition(job.done(s), job.waiting(s), job.failed(s), { timeoutMs: 10_000 }),
      },
    });
    const jobWaiting = defineFlow(job.waiting, {
      signals: { tick: (s) => StateResult.call("beep", { n: s.n }) },
      handlers: { beep: { on: "call", args: passedByCaller<{ n: number }>(), outcomes: { beeped: ok() } } },
    });
    const jobDone = defineFlow(job.done, {
      handlers: { work: { on: "transition", args: () => ({}), outcomes: { worked: ok() } } },
    });
    defineFlow(job.failed, {});
    let finish: () => void = () => {};
    const target = { job: { n: 0 } };
    let beeped = false;
    apply(target, [job], (sm) => {
      sm.addHandler(
        jobDone.work,
        (_args, { answer }) =>
          new Promise((resolve) => {
            finish = () => resolve(answer.worked());
          }),
      );
      sm.addHandler(jobWaiting.beep, (_args, { answer }) => {
        beeped = true;
        return answer.beeped();
      });
    });
    const send = await lock(target);
    const started = send(hold());

    const aborting = send(tick(), { abort: true });

    expect(aborting.code).toBe("SF037");
    expect(aborting.message).toBe("tick changes nothing; the transition continues");
    expect(beeped).toBe(false);
    finish();
    expect((await started.done()).kind).toBe(ResultKind.OK);
    expect(variantOf(target.job)).toBe("job.done");
    await send[Symbol.asyncDispose]();
  });

  it("a call answers an abort as its node's row: with another node's change the abort is accepted, the call runs, and the calling node's transition ends aborted in its temp", async () => {
    const job = defineState<{ n: number }>()
      .name("job")
      .signals({ tick, hold })
      .variant("idle", { initial: true })
      .variant("waiting")
      .variant("done", { async: true })
      .variant("failed")
      .build();
    defineFlow(job.idle, {
      signals: {
        hold: (s) => StateResult.transition(job.done(s), job.waiting(s), job.failed(s), { timeoutMs: 10_000 }),
      },
    });
    const jobWaiting = defineFlow(job.waiting, {
      signals: { tick: (s) => StateResult.call("beep", { n: s.n }) },
      handlers: { beep: { on: "call", args: passedByCaller<{ n: number }>(), outcomes: { beeped: ok() } } },
    });
    const jobDone = defineFlow(job.done, {
      handlers: { work: { on: "transition", args: () => ({}), outcomes: { worked: ok() } } },
    });
    defineFlow(job.failed, {});
    const meter = defineState<{ n: number }>()
      .name("meter")
      .signals({ tick })
      .variant("off", { initial: true })
      .variant("on")
      .build();
    defineFlow(meter.off, { signals: { tick: (s) => meter.on(s) } });
    defineFlow(meter.on, {});
    const target = { job: { n: 0 }, meter: { n: 0 } };
    const beeped: unknown[] = [];
    apply(target, [job, meter], (sm) => {
      // The work ends when its transition is aborted.
      sm.addHandler(
        jobDone.work,
        (_args, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason));
          }),
      );
      sm.addHandler(jobWaiting.beep, (args, { answer }) => {
        beeped.push(args);
        return answer.beeped();
      });
    });
    const send = await lock(target);
    const started = send(hold());

    const aborting = send(tick(), { abort: true });

    expect((await aborting.done()).kind).toBe(ResultKind.OK);
    expect(beeped).toEqual([{ n: 0 }]);
    expect(String(await started.done())).toBe("Rejected: aborted by tick");
    expect([variantOf(target.job), variantOf(target.meter)]).toEqual(["job.waiting", "meter.on"]);
    await send[Symbol.asyncDispose]();
  });

  // The fixture declares its handlers in the variants' options and asks for a call by the handler's ref.
  it("the compile fixture fails exactly on its marked lines: outcomes with data, a promise or data from the implementation, undeclared arguments, a call of another variant, a handler that is no call, a builder on a call, and passedByCaller on another moment", () => {
    const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const file = join(repo, "src/.tests/fixtures/call-typing.ts");
    const config = ts.readConfigFile(join(repo, "tsconfig.json"), ts.sys.readFile);
    const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, repo);
    const program = ts.createProgram([file], options);
    const source = program.getSourceFile(file);
    if (source === undefined) {
      throw new Error(`the compiler did not read ${file}`);
    }
    const diagnosed = new Map<number, string>();
    for (const diagnostic of ts.getPreEmitDiagnostics(program, source)) {
      const line = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1;
      diagnosed.set(line, ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    }
    const marked = source.text.split("\n").flatMap((text, i) => (/\/\/ EXPECT ERROR\s*$/.test(text) ? [i + 1] : []));

    // The messages of unmarked lines show in the failure, so a wrong typing is readable from it.
    expect([...diagnosed].filter(([line]) => !marked.includes(line))).toEqual([]);
    expect([...diagnosed.keys()].sort((a, b) => a - b)).toEqual(marked);
    expect(marked.length).toBeGreaterThan(0);
  }, 60_000); // A program over the package's sources takes the compiler a few seconds.
});

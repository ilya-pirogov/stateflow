import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type HandlerRef,
  HandlerResult,
  type InstanceOf,
  type Items,
  lock,
  ok,
  ResultKind,
  replaceHandlers,
  type StateManager,
  StateResult,
  stateVar,
} from "..";
import errorCodes from "../error-codes.json";

/**
 * Every declared handler is set: the target's first send throws, naming each handler of its flow, nested states'
 * included, that has neither an implementation nor a stand-in. replaceHandlers stands in for every declared handler of
 * one target until its dispose, which makes the next send check again. Definitions with reducers are made inside each
 * test, because defineFlow binds once per variant.
 */
describe("every declared handler is set", () => {
  const suffix = (code: string): string => ` [${code}] ${(errorCodes as Record<string, { fix: string }>)[code].fix}`;
  const variantOf = (instance: object): string => String(stateVar(instance));
  const start = defineSignal("start");
  const stop = defineSignal("stop");
  const bump = defineSignal("bump");
  /** What a stand-in's tools carry, as the engine passes them untyped. */
  type Tools = { answer: Record<string, (data?: object) => unknown> };

  /** A motor, which start takes from idle to running, whose enter handler spin and exit handler brake are declared. */
  function defineMotor() {
    const motor = defineState<{ rpm: number }>()
      .name("motor")
      .signals({ start, stop })
      .variant("idle", {
        initial: true,
        handlers: { brake: { on: "exit", args: (m) => ({ rpm: m.rpm }), outcomes: { braked: ok() } } },
      })
      .variant("running", {
        handlers: { spin: { on: "enter", args: (m) => ({ rpm: m.rpm }), outcomes: { spun: ok() } } },
      })
      .build();
    defineFlow(motor.idle, { start: (m) => motor.running({ rpm: 100 + m.rpm }) });
    defineFlow(motor.running, { stop: (m) => motor.idle(m) });
    return motor;
  }

  /** A machine that holds a motor, whose own variant declares no handler. */
  function defineMachine(motor: ReturnType<typeof defineMotor>) {
    return defineState<{ motor: InstanceOf<typeof motor> }>()
      .name("machine")
      .holds({ motor })
      .variant("on", { initial: true })
      .build();
  }

  function apply(target: object, states: object[], setup: (sm: StateManager) => void): void {
    applyFlow(target as never, states as never, setup, { logHandlers: [() => {}] });
  }

  /** A stand-in that records each handler it stands in for and answers that handler's first outcome. */
  function recordingStandIn(calls: string[]) {
    return (handler: HandlerRef) => (_args: object, tools: object) => {
      calls.push(handler.id);
      return Object.values((tools as Tools).answer)[0]();
    };
  }

  /** A ticker: start enters on, whose work watch answers seen, which on's row folds into n; bump gives on another
   * instance that leaves the work's arguments as they were. */
  function defineTicker() {
    const ticker = defineState<{ n: number; bumps: number }>()
      .name("ticker")
      .signals({ start, bump })
      .variant("off", { initial: true })
      .variant("on", {
        handlers: { watch: { on: "background", args: () => ({}), outcomes: { seen: ok<{ m: number }>() } } },
      })
      .build();
    defineFlow(ticker.off, { start: (t) => ticker.on(t) });
    defineFlow(ticker.on, {
      signals: { bump: (t) => ({ ...t, bumps: t.bumps + 1 }) },
      outcomes: { seen: (t, { m }) => ({ ...t, n: m }) },
    });
    return ticker;
  }

  /** A job: start declares a transition from idle through loading to ready, whose transition handler load is its work
   * and whose enter handler show runs at its end. */
  function defineJob() {
    const job = defineState<{ n: number }>()
      .name("job")
      .signals({ start, stop })
      .variant("idle", { initial: true })
      .variant("loading", { transitional: true })
      .variant("ready", {
        async: true,
        handlers: {
          load: { on: "transition", args: () => ({}), outcomes: { loaded: ok() } },
          show: { on: "enter", args: () => ({}), outcomes: { shown: ok() } },
        },
      })
      .build();
    defineFlow(job.idle, {
      start: (j) => StateResult.transition(job.ready(j), job.loading(j), job.idle(j), { timeoutMs: 60_000 }),
    });
    defineFlow(job.loading, {});
    defineFlow(job.ready, { stop: (j) => job.idle(j) });
    return job;
  }

  describe("the check at the first send", () => {
    it("a first send throws when declared handlers have no implementation, naming each, nested states' included, and commits nothing", () => {
      const motor = defineMotor();
      const machine = defineMachine(motor);
      const target = { machine: { motor: motor.idle({ rpm: 0 }) } };
      apply(target, [machine], () => {});

      expect(() => dispatch(target, start())).toThrow(
        `Object: no implementation is set for motor.idle.brake, motor.running.spin; register each with addHandler, or replace the handlers with replaceHandlers${suffix("SF103")}`,
      );
      expect(variantOf(target.machine.motor)).toBe("motor.idle");
    });

    it("names only the handlers that have none, and a send under a lock throws as a bare dispatch does", async () => {
      const motor = defineMotor();
      const target = { motor: { rpm: 0 } };
      apply(target, [motor], (sm) => sm.addHandler(motor.idle.handlers.brake, (_args, { answer }) => answer.braked()));

      await using send = await lock(target);
      expect(() => send(start())).toThrow("no implementation is set for motor.running.spin;");
      expect(variantOf(target.motor)).toBe("motor.idle");
    });

    it("an abort with nothing pending to abort is checked as any first send, and throws", () => {
      const motor = defineMotor();
      const target = { motor: { rpm: 0 } };
      apply(target, [motor], () => {});

      expect(() => dispatch(target, start(), { abort: true })).toThrow("no implementation is set for");
    });

    it("a handler an adder registered on the declaring variant for its moment counts as set", () => {
      const motor = defineMotor();
      const target = { motor: { rpm: 0 } };
      const calls: string[] = [];
      apply(target, [motor], (sm) => {
        sm.addExitHandler(motor.idle, () => HandlerResult.ok());
        sm.addEnterHandler(motor.running, () => {
          calls.push("added spin");
          return HandlerResult.ok();
        });
      });

      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);
      expect(calls).toEqual(["added spin"]);
    });

    it("checks a definition the flow holds without a .holds() that names it, as the items of an Items", () => {
      const motor = defineMotor();
      const shop = defineState<{ motors: Items<typeof motor> }>()
        .name("shop")
        .signals({ start })
        .variant("open", { initial: true })
        .build();
      defineFlow(shop.open, {});
      const target = { shop: { motors: motor.items() } };
      apply(target, [shop], () => {});

      expect(() => dispatch(target, start())).toThrow(
        "no implementation is set for motor.idle.brake, motor.running.spin;",
      );
    });
  });

  describe("replaceHandlers", () => {
    it("stands in for every declared handler of the target, registered or not, so a flow with none runs on stand-ins alone", () => {
      const motor = defineMotor();
      const target = { motor: { rpm: 0 } };
      const calls: string[] = [];
      apply(target, [motor], (sm) =>
        sm.addHandler(motor.idle.handlers.brake, (_args, { answer }) => {
          calls.push("real brake");
          return answer.braked();
        }),
      );

      using _standIns = replaceHandlers(target, recordingStandIn(calls));
      const result = dispatch(target, start());

      expect(result.kind).toBe(ResultKind.OK);
      expect(calls).toEqual(["motor.idle.brake", "motor.running.spin"]);
      expect(result.outcomes.map(({ handler, name }) => `${handler}:${name}`)).toEqual([
        "motor.idle.brake:braked",
        "motor.running.spin:spun",
      ]);
    });

    it("its dispose puts the implementations back and makes the next send check again", () => {
      const motor = defineMotor();
      const target = { motor: { rpm: 0 } };
      const calls: string[] = [];
      apply(target, [motor], (sm) =>
        sm.addHandler(motor.idle.handlers.brake, (_args, { answer }) => {
          calls.push("real brake");
          return answer.braked();
        }),
      );

      const standIns = replaceHandlers(target, recordingStandIn(calls));
      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);
      expect(dispatch(target, stop()).kind).toBe(ResultKind.OK);
      standIns[Symbol.dispose]();

      expect(() => dispatch(target, start())).toThrow("no implementation is set for motor.running.spin;");
      using _again = replaceHandlers(target, recordingStandIn(calls));
      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);
      expect(calls).toEqual(["motor.idle.brake", "motor.running.spin", "motor.idle.brake", "motor.running.spin"]);
    });

    it("asks the stand-in for a handler only where the handler runs, not on a step that leaves its work running", () => {
      const ticker = defineTicker();
      const target = { ticker: { n: 0, bumps: 0 } };
      apply(target, [ticker], () => {});
      const asked: string[] = [];

      using _standIns = replaceHandlers(target, (handler) => {
        asked.push(handler.id);
        return () => new Promise(() => {});
      });
      dispatch(target, start());
      dispatch(target, bump());
      dispatch(target, bump());

      expect(target.ticker.bumps).toBe(2);
      expect(asked).toEqual(["ticker.on.watch"]);
    });

    it("a dispose of an earlier one leaves a later one in force", () => {
      const motor = defineMotor();
      const target = { motor: { rpm: 0 } };
      apply(target, [motor], () => {});
      const calls: string[] = [];

      const earlier = replaceHandlers(target, recordingStandIn(calls));
      using _later = replaceHandlers(target, recordingStandIn(calls));
      earlier[Symbol.dispose]();

      expect(dispatch(target, start()).kind).toBe(ResultKind.OK);
      expect(calls).toEqual(["motor.idle.brake", "motor.running.spin"]);
    });

    it("after its dispose, a work's answer folds, though the work has no implementation", async () => {
      const ticker = defineTicker();
      const target = { ticker: { n: 0, bumps: 0 } };
      apply(target, [ticker], () => {});
      let see = (_m: number) => {};

      const standIns = replaceHandlers(target, () => (_args, tools) => {
        return new Promise((resolve) => {
          see = (m) => resolve((tools as Tools).answer.seen({ m }));
        });
      });
      const started = dispatch(target, start());
      standIns[Symbol.dispose]();
      see(5);

      expect((await started.done()).kind).toBe(ResultKind.OK);
      expect(target.ticker.n).toBe(5);
    });

    it("after its dispose, a transition's end runs with what is set then, and a send queued behind it is checked", async () => {
      const job = defineJob();
      const target = { job: { n: 0 } };
      apply(target, [job], () => {});
      const calls: string[] = [];
      let finishLoad = () => {};

      const standIns = replaceHandlers(target, (handler) => (_args, tools) => {
        calls.push(handler.id);
        const { answer } = tools as Tools;
        return new Promise((resolve) => {
          finishLoad = () => resolve(answer.loaded());
        });
      });
      await using send = await lock(target);
      const started = send(start());
      const queued = send(stop());
      standIns[Symbol.dispose]();
      finishLoad();

      expect((await started.done()).kind).toBe(ResultKind.OK);
      expect(variantOf(target.job)).toBe("job.ready");
      // show, the enter handler of the end, had its stand-in no more and no implementation, so nothing ran for it.
      expect(calls).toEqual(["job.ready.load"]);
      const refused = await queued.done();
      expect(refused.kind).toBe(ResultKind.Error);
      expect(refused.error?.message).toContain("no implementation is set for job.ready.load, job.ready.show;");
    });

    it("acts on its target only: another target of the same definitions keeps its own handlers and its own check", () => {
      const motor = defineMotor();
      const replaced = { motor: { rpm: 0 } };
      const other = { motor: { rpm: 0 } };
      const calls: string[] = [];
      const setup = (sm: StateManager) =>
        sm.addHandler(motor.idle.handlers.brake, (_args, { answer }) => {
          calls.push("real brake");
          return answer.braked();
        });
      apply(replaced, [motor], setup);
      apply(other, [motor], setup);

      using _standIns = replaceHandlers(replaced, recordingStandIn(calls));
      expect(dispatch(replaced, start()).kind).toBe(ResultKind.OK);
      expect(() => dispatch(other, start())).toThrow("no implementation is set for motor.running.spin;");
      expect(calls).toEqual(["motor.idle.brake", "motor.running.spin"]);
    });
  });
});

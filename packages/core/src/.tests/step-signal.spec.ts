import { describe, expect, it } from "vitest";

import {
  applyFlow,
  Box,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type HandlerRef,
  type InstanceOf,
  ok,
  ResultKind,
  rejected,
  type StateManager,
  StateResult,
} from "..";

/**
 * The step's AbortSignal, which every declared enter and update handler gets in its tools. It aborts when the step
 * that ran the handler does not commit, whatever kept it from committing, so the handler releases what it made in that
 * call, such as a handle it answered in an outcome that never landed; once the step committed, it never aborts. A step
 * runs its handlers in rounds: the first for the changes its reducers made, and a further round for the nodes that
 * another state's row for a handler's outcome changes; the rounds commit together or not at all. Definitions are made
 * inside each test, because defineFlow binds once per variant.
 */
describe("the step's AbortSignal", () => {
  const start = defineSignal("start");
  const bump = defineSignal("bump");
  const stop = defineSignal("stop");

  /** What a handler makes: a poll that runs until the handler's abort listener stops it. */
  type Poll = { running: boolean };
  type PollerProps = { n: number; poll: Box<Poll> | null };

  /**
   * A poller: idle -> polling on start, a new polling instance on bump, idle on stop. Polling declares the enter
   * handlers begin, which may answer the poll it started, and check, which may refuse; the update handlers adjust,
   * which may answer a poll it started again or refuse, and recheck, which may refuse; and the exit handler release,
   * which may refuse. `started` is polling's row of begin's started and adjust's restarted, which by default puts the
   * poll in props.
   */
  function definePoller(started = (s: PollerProps, { poll }: { poll: Box<Poll> }): PollerProps => ({ ...s, poll })) {
    const poller = defineState<PollerProps>()
      .name("poller")
      .signals({ start, bump, stop })
      .variant("idle", { initial: true })
      .variant("polling", {
        handlers: {
          begin: { on: "enter", args: () => ({}), outcomes: { started: ok<{ poll: Box<Poll> }>(), begun: ok() } },
          check: { on: "enter", args: () => ({}), outcomes: { fine: ok(), noElement: rejected("no element") } },
          adjust: {
            on: "update",
            args: (s) => ({ n: s.n }),
            outcomes: { restarted: ok<{ poll: Box<Poll> }>(), adjusted: ok(), refused: rejected("refused") },
          },
          recheck: {
            on: "update",
            args: (s) => ({ n: s.n }),
            outcomes: { stillFine: ok(), stillNoElement: rejected("no element") },
          },
          release: { on: "exit", args: () => ({}), outcomes: { released: ok(), stuck: rejected("refused") } },
        },
      })
      .build();

    defineFlow(poller.idle, { signals: { start: (s) => poller.polling(s) } });
    defineFlow(poller.polling, {
      signals: { bump: (s) => ({ ...s, n: s.n + 1 }), stop: (s) => poller.idle({ ...s, poll: null }) },
      outcomes: { started, restarted: started },
    });

    return poller;
  }
  type Poller = ReturnType<typeof definePoller>;

  /** Starts a poll, stopped when `signal` aborts, and returns it boxed, as a handler answers it. */
  function startPoll(polls: Poll[], signal: AbortSignal): Box<Poll> {
    const poll: Poll = { running: true };
    polls.push(poll);

    signal.addEventListener(
      "abort",
      () => {
        poll.running = false;
      },
      { once: true },
    );

    return Box.of(poll);
  }

  /**
   * A setup that runs `setup`, then `defaults`, through a copy of `sm` (a plain object of functions) whose addHandler
   * registers a handler only the first time it is given one, so each default stands in for a handler `setup` left
   * unregistered. The target's first send needs every declared handler, and a second addHandler of one handler throws.
   */
  function withDefaults(
    setup: (sm: StateManager) => void,
    defaults: (sm: StateManager) => void,
  ): (sm: StateManager) => void {
    return (sm) => {
      const registered = new Set<HandlerRef>();
      const once = {
        ...sm,
        addHandler: (handler: HandlerRef, implementation: never) => {
          if (!registered.has(handler)) {
            registered.add(handler);
            sm.addHandler(handler, implementation);
          }
        },
      } as StateManager;
      setup(once);
      defaults(once);
    };
  }

  /** Every handler of `poller` answering an outcome that changes nothing. */
  function pollerDefaults(poller: Poller) {
    return (sm: StateManager): void => {
      sm.addHandler(poller.polling.handlers.begin, (_args, { answer }) => answer.begun());
      sm.addHandler(poller.polling.handlers.check, (_args, { answer }) => answer.fine());
      sm.addHandler(poller.polling.handlers.adjust, (_args, { answer }) => answer.adjusted());
      sm.addHandler(poller.polling.handlers.recheck, (_args, { answer }) => answer.stillFine());
      sm.addHandler(poller.polling.handlers.release, (_args, { answer }) => answer.released());
    };
  }

  /** A target of the poller's flow, with the handlers `setup` registers and the others' defaults. */
  function makePoller(poller: Poller, setup: (sm: StateManager) => void): { poller: InstanceOf<Poller> } {
    const target = { poller: { n: 0, poll: null } };
    applyFlow(target, [poller], withDefaults(setup, pollerDefaults(poller)));

    return target as unknown as { poller: InstanceOf<Poller> };
  }

  it("an enter handler's poll, answered in an outcome with data, stops when a later handler of the same round refuses: the listener runs, and nothing commits", () => {
    const poller = definePoller();

    const polls: Poll[] = [];
    const target = makePoller(poller, (sm) => {
      sm.addHandler(poller.polling.handlers.begin, (_args, { answer, signal }) =>
        answer.started({ poll: startPoll(polls, signal) }),
      );
      sm.addHandler(poller.polling.handlers.check, (_args, { answer }) => answer.noElement());
    });
    const before = target.poller;

    const result = dispatch(target, start());

    expect(result.message).toBe("no element");
    expect(target.poller).toBe(before);

    expect(polls).toEqual([{ running: false }]);
  });

  it("an update handler's poll stops the same way when a later handler of the same round refuses", () => {
    const poller = definePoller();

    const polls: Poll[] = [];
    const target = makePoller(poller, (sm) => {
      sm.addHandler(poller.polling.handlers.adjust, (_args, { answer, signal }) =>
        answer.restarted({ poll: startPoll(polls, signal) }),
      );
      sm.addHandler(poller.polling.handlers.recheck, (_args, { answer }) => answer.stillNoElement());
    });

    // start enters polling; the update handlers run only on bump.
    dispatch(target, start());
    const before = target.poller;

    const result = dispatch(target, bump());

    expect(result.message).toBe("no element");
    expect(target.poller).toBe(before);

    expect(polls).toEqual([{ running: false }]);
  });

  it.each<[string, (polls: Poll[]) => { poller: InstanceOf<Poller> }, string]>([
    [
      "a later handler of the same round throws",
      (polls) => {
        const poller = definePoller();

        return makePoller(poller, (sm) => {
          sm.addHandler(poller.polling.handlers.begin, (_args, { answer, signal }) =>
            answer.started({ poll: startPoll(polls, signal) }),
          );
          sm.addHandler(poller.polling.handlers.check, () => {
            throw new Error("no element");
          });
        });
      },
      "no element",
    ],
    [
      "the outcome does not fold: its row throws",
      (polls) => {
        const poller = definePoller(() => {
          throw new Error("the reducer broke");
        });

        return makePoller(poller, (sm) => {
          sm.addHandler(poller.polling.handlers.begin, (_args, { answer, signal }) =>
            answer.started({ poll: startPoll(polls, signal) }),
          );
        });
      },
      "the reducer broke",
    ],
  ])("the poll stops when %s: the dispatch is an Error, and nothing commits", (_what, make, message) => {
    const polls: Poll[] = [];
    const target = make(polls);
    const before = target.poller;

    const result = dispatch(target, start());

    expect(result.kind).toBe(ResultKind.Error);
    expect(result.error?.message).toBe(message);
    expect(target.poller).toBe(before);

    expect(polls).toEqual([{ running: false }]);
  });

  /** A lamp, a state of the poller's flow that takes start too, so its rows come second; on's enter handler light may
   * refuse. */
  function defineLamp() {
    return defineState<{ on: boolean }>()
      .name("lamp")
      .signals({ start })
      .variant("off", { initial: true })
      .variant("on", {
        handlers: { light: { on: "enter", args: () => ({}), outcomes: { lit: ok(), noBulb: rejected("no bulb") } } },
      })
      .build();
  }
  type Lamp = ReturnType<typeof defineLamp>;

  it.each<[string, (lamp: Lamp) => StateResult | InstanceOf<Lamp>, string]>([
    [
      "another state's answer to the outcome refuses",
      () => StateResult.rejected("the lamp is busy"),
      "the lamp is busy",
    ],
    [
      "a handler of the further round that another state's answer adds refuses, since the step, not the round, commits or not",
      (lamp) => lamp.on({ on: true }),
      "no bulb",
    ],
  ])("the poll stops when %s, and nothing commits", (_what, lampAnswer, refusal) => {
    const poller = definePoller();
    const lamp = defineLamp();
    defineFlow(lamp.off, { outcomes: { started: () => lampAnswer(lamp) } });

    const polls: Poll[] = [];
    const target = { poller: { n: 0, poll: null }, lamp: { on: false } };
    applyFlow(
      target,
      [poller, lamp],
      withDefaults((sm) => {
        sm.addHandler(poller.polling.handlers.begin, (_args, { answer, signal }) =>
          answer.started({ poll: startPoll(polls, signal) }),
        );
        sm.addHandler(lamp.on.handlers.light, (_args, { answer }) => answer.noBulb());
      }, pollerDefaults(poller)),
    );
    const before = { ...target };

    const result = dispatch(target, start());

    expect(result.message).toBe(refusal);
    expect(target.poller).toBe(before.poller);
    expect(target.lamp).toBe(before.lamp);

    expect(polls).toEqual([{ running: false }]);
  });

  it("the poll stops when a throw stops the step before its commit, a string form that throws while the step is logged", () => {
    const poller = defineState<PollerProps>()
      .name("poller")
      .signals({ start })
      .variant("idle", { initial: true })
      .variant("polling", {
        handlers: { begin: { on: "enter", args: () => ({}), outcomes: { started: ok<{ poll: Box<Poll> }>() } } },
      })
      .stringRepr((s) => {
        if (s.poll !== null) {
          throw new Error("no string form with a poll");
        }

        return `n=${s.n}`;
      })
      .build();

    defineFlow(poller.idle, { signals: { start: (s) => poller.polling(s) } });
    defineFlow(poller.polling, { outcomes: { started: (s, { poll }) => ({ ...s, poll }) } });

    const polls: Poll[] = [];
    const target = { poller: { n: 0, poll: null } };
    applyFlow(target, [poller], (sm) => {
      sm.addHandler(poller.polling.handlers.begin, (_args, { answer, signal }) => {
        const poll: Poll = { running: true };
        polls.push(poll);

        signal.addEventListener("abort", () => {
          poll.running = false;
        });

        return answer.started({ poll: Box.of(poll) });
      });
    });
    const before = target.poller;

    expect(() => dispatch(target, start())).toThrow("no string form with a poll");

    expect(target.poller).toBe(before);

    expect(polls).toEqual([{ running: false }]);
  });

  it("a committed step never aborts its signal, also when later steps of the node are refused; a refused step aborts its own", () => {
    const poller = definePoller();

    const polls: Poll[] = [];
    const signals: AbortSignal[] = [];
    let refuse = false;
    const target = makePoller(poller, (sm) => {
      sm.addHandler(poller.polling.handlers.begin, (_args, { answer, signal }) => {
        signals.push(signal);
        return answer.started({ poll: startPoll(polls, signal) });
      });
      sm.addHandler(poller.polling.handlers.adjust, (_args, { answer, signal }) => {
        signals.push(signal);
        return refuse ? answer.refused() : answer.adjusted();
      });
      sm.addHandler(poller.polling.handlers.release, (_args, { answer }) =>
        refuse ? answer.stuck() : answer.released(),
      );
    });

    dispatch(target, start());
    dispatch(target, bump());

    refuse = true;
    dispatch(target, bump());
    dispatch(target, stop());

    expect(String(target.poller)).toMatch(/^poller\.polling\(n=1 poll=Box/);
    expect(target.poller.poll?.deref()).toBe(polls[0]);

    expect(polls).toEqual([{ running: true }]);

    // The enter's step and the first bump's committed; the second bump's was refused.
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false, true]);
  });

  it("a step into failed commits whatever its handlers answer, so its signal never aborts, while the refused step's has", () => {
    const begin = {
      on: "enter",
      args: (s: PollerProps) => ({ variant: String(s) }),
      outcomes: { started: ok<{ poll: Box<Poll> }>() },
    } as const;
    const check = { on: "enter", args: () => ({}), outcomes: { noElement: rejected("no element") } } as const;
    const poller = defineState<PollerProps>()
      .name("poller")
      .signals({ start })
      .variant("idle", { initial: true })
      .variant("polling", { handlers: { begin, check } })
      .variant("stalled", { handlers: { begin, check } })
      .build();

    defineFlow(poller.idle, { signals: { start: (s) => StateResult.ok(poller.polling(s), poller.stalled(s)) } });
    defineFlow(poller.polling, { outcomes: { started: (s, { poll }) => ({ ...s, poll }) } });
    defineFlow(poller.stalled, { outcomes: { started: (s, { poll }) => ({ ...s, poll }) } });

    const polls: Array<{ variant: string; running: boolean }> = [];
    const target = { poller: { n: 0, poll: null } };
    applyFlow(target, [poller], (sm) => {
      for (const variant of [poller.polling, poller.stalled]) {
        sm.addHandler(variant.handlers.begin, ({ variant: name }, { answer, signal }) => {
          const poll = { variant: name, running: true };
          polls.push(poll);

          signal.addEventListener("abort", () => {
            poll.running = false;
          });

          return answer.started({ poll: Box.of(poll) });
        });
        sm.addHandler(variant.handlers.check, (_args, { answer }) => answer.noElement());
      }
    });
    const typed = target as unknown as { poller: InstanceOf<typeof poller> };

    const result = dispatch(target, start());

    // The refusal of polling merged with the step into failed's own refusal, which joins the result as an Error.
    expect(result.kind).toBe(ResultKind.Error);

    expect(String(typed.poller)).toMatch(/^poller\.stalled\(n=0 poll=Box/);

    expect(polls).toEqual([
      { variant: "poller.polling(n=0 poll=N)", running: false },
      { variant: "poller.stalled(n=0 poll=N)", running: true },
    ]);
  });

  it("a declared transition's end step gives its enter handlers a signal of its own, apart from the work's, which aborts when a later handler of the end refuses", async () => {
    const job = defineState<{ poll: Box<Poll> | null }>()
      .name("job")
      .signals({ start })
      .variant("idle", { initial: true })
      .variant("starting", { transitional: true })
      .variant("running", {
        async: true,
        handlers: {
          work: { on: "transition", args: () => ({}), outcomes: { worked: ok() } },
          begin: { on: "enter", args: () => ({}), outcomes: { started: ok<{ poll: Box<Poll> }>() } },
          check: { on: "enter", args: () => ({}), outcomes: { noWorker: rejected("no worker") } },
        },
      })
      .variant("failed")
      .build();

    defineFlow(job.idle, {
      signals: { start: (s) => StateResult.transition(job.running(s), job.starting(s), job.failed(s)) },
    });
    defineFlow(job.running, { outcomes: { started: (s, { poll }) => ({ ...s, poll }) } });

    let work: AbortSignal | undefined;
    let end: AbortSignal | undefined;
    const poll: Poll = { running: true };
    const target = { job: { poll: null } };
    applyFlow(target, [job], (sm) => {
      sm.addHandler(job.running.handlers.work, async (_args, { answer, signal }) => {
        work = signal;
        return answer.worked();
      });
      sm.addHandler(job.running.handlers.begin, (_args, { answer, signal }) => {
        end = signal;

        signal.addEventListener("abort", () => {
          poll.running = false;
        });

        return answer.started({ poll: Box.of(poll) });
      });
      sm.addHandler(job.running.handlers.check, (_args, { answer }) => answer.noWorker());
    });

    const result = await dispatch(target, start()).done();

    expect(result.message).toBe("no worker");
    expect(String(target.job)).toBe("job.failed(poll=N)");

    expect(poll.running).toBe(false);

    expect(end).toBeInstanceOf(AbortSignal);
    expect(end).not.toBe(work);
  });

  it("the signal aborts inside the dispatch: a listener's synchronous dispatch to its own target throws, as a handler's does", () => {
    const poller = definePoller();

    const thrown: unknown[] = [];
    const target = makePoller(poller, (sm) => {
      sm.addHandler(poller.polling.handlers.begin, (_args, { answer, signal }) => {
        signal.addEventListener("abort", () => {
          try {
            dispatch(target, stop());
          } catch (err) {
            thrown.push((err as Error).message);
          }
        });

        return answer.begun();
      });
      sm.addHandler(poller.polling.handlers.check, (_args, { answer }) => answer.noElement());
    });

    dispatch(target, start());

    expect(thrown).toEqual([
      "Cannot dispatch to Object from inside its own dispatch [SF016] Return a named result from the handler, or send after the dispatch returns.",
    ]);
  });
});

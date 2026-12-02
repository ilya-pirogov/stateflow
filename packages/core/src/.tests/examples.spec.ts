import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  driverActive,
  driverState,
  type Manifest,
  media,
  Player,
  producer,
  producerActive,
  type RtpProducer,
  recordingWorld,
  Session,
  type Track,
  transport,
  transportOpen,
  type WireSocket,
  type World,
} from "../../examples/examples";
import {
  addGlobalLogHandler,
  Box,
  type HandlerRef,
  type Implementation,
  noOutcome,
  ResultKind,
  replaceHandlers,
  type StateFlowLogEntry,
  stateVar,
  TransitionAborted,
} from "..";

/**
 * The library's acceptance: the player and the session of examples.ts are tested through their real constructors
 * and methods with a stand-in for every declared handler, set by `standIns` below over replaceHandlers, since core
 * cannot use the dummies of @state-flow/tools, which depend on it. A handler the test scripts answers as scripted, the
 * world's answers among them; any other does nothing, and an unscripted transition's work answers no outcome at once,
 * so its transition reaches its end. A method resolves only when its signal reached its end; a refusal, a timeout or
 * an abort rejects, and the test then reads the state it left. After each test the recording world must have no call:
 * a world call, answered or thrown, could end in a failed state and let a wrong test pass.
 */
describe("acceptance", () => {
  let world: World;
  let worldCalls: string[];

  beforeEach(() => {
    ({ world, calls: worldCalls } = recordingWorld());
  });

  afterEach(() => {
    expect(worldCalls).toEqual([]);
  });

  const { fetchManifest, attach, detach } = driverActive;
  const { produce, pauseOrResume, closeProducer } = producerActive;
  const { connect, closeSocket } = transportOpen;

  /** What a test scripts for one declared handler: the handler's id and what stands in for it. A function of `never`
   * parameters accepts an implementation of any handler; standIns calls it with what the engine passes for its id. */
  type Scripted = readonly [id: string, standIn: (args: never, tools: never) => unknown];

  /** `standIn` as the script of `handler`, typed as an implementation of it. */
  const scripted = <R extends HandlerRef>(handler: R, standIn: Implementation<R>): Scripted => [handler.id, standIn];

  /**
   * Stands in for every declared handler of `target` until disposed: a handler `scripts` names runs its script with
   * what an implementation gets; any other answers noOutcome, by a promise at a transition, so its work ends with no
   * outcome. `calls` records each call as "<handler id> <path of its node>".
   */
  function standIns(target: object, ...scripts: Scripted[]): Disposable & { calls: string[] } {
    const byId = new Map(scripts);
    const calls: string[] = [];
    const standing = replaceHandlers(target, (handler, { on, path }) => (args, tools) => {
      calls.push(`${handler.id} ${path}`);
      // The script was typed for the handler of this id, so it takes what the engine passes for it.
      const script = byId.get(handler.id) as ((args: object, tools: object) => unknown) | undefined;
      if (script !== undefined) {
        return script(args, tools);
      }
      return on === "transition" ? Promise.resolve(noOutcome) : noOutcome;
    });
    return { calls, [Symbol.dispose]: () => standing[Symbol.dispose]() };
  }

  /** A transition's stand-in that answers only when its signal aborts, by rejecting with the reason. `working`
   * resolves to that signal once it was called, so the transition is pending from then on. */
  function waitingForAbort() {
    let started: (signal: AbortSignal) => void = () => {};
    const working = new Promise<AbortSignal>((resolve) => {
      started = resolve;
    });
    const transition = (_args: object, { signal }: { readonly signal: AbortSignal }) => {
      started(signal);
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    return { working, transition };
  }

  describe("player", () => {
    const url = "https://example.com/movie";
    const fakeManifest: Manifest = { url, tracks: ["video", "audio"] };

    it("play reaches active with the manifest the world gave", async () => {
      const player = new Player(world);
      using _standIns = standIns(
        player,
        scripted(fetchManifest, async (_args, { answer }) => answer.loaded({ manifest: fakeManifest })),
      );

      const result = await player.play(url);

      expect(result.kind).toBe(ResultKind.OK);
      expect(stateVar(player.driver)).toBe(driverState.active);
      expect(player.driver.manifest).toBe(fakeManifest);
    });

    it("play with a world that refuses rejects with the refusal, once the driver is failed with it as its reason", async () => {
      const player = new Player(world);
      using _standIns = standIns(
        player,
        scripted(fetchManifest, async (_args, { answer }) => answer.noManifest()),
      );

      await expect(player.play(url)).rejects.toThrow("no manifest");

      expect(stateVar(player.driver)).toBe(driverState.failed);
      // Put there by failed's `failure` row, with the kind of the failure.
      expect(player.driver.reason).toBe("no manifest");
      expect(player.driver.failure).toBe("rejected");
    });

    it("a play the world does not answer is activating for the default 500 ms, then rejects with the timeout, once the driver is failed", async () => {
      const { working, transition } = waitingForAbort();
      const player = new Player(world);
      using _standIns = standIns(player, scripted(fetchManifest, transition));
      vi.useFakeTimers();
      try {
        const timeout =
          "driver did not reach driver.active within 500 ms [SF035] Make the work answer sooner or raise timeoutMs; release what it acquired on abort.";
        const playing = player.play(url);
        // Awaited after the timers run, so the rejection has its handler before it happens.
        const rejected = expect(playing).rejects.toThrow(timeout);
        await working;

        await vi.advanceTimersByTimeAsync(499);
        expect(stateVar(player.driver)).toBe(driverState.activating);
        await vi.advanceTimersByTimeAsync(1);
        await rejected;

        expect(stateVar(player.driver)).toBe(driverState.failed);
        expect(player.driver.reason).toBe(timeout);
        expect(player.driver.failure).toBe("timeout");
      } finally {
        vi.useRealTimers();
      }
    });

    it("stop during play aborts it: the work's signal says 'aborted by stop', play rejects with that, the driver is idle, and stop resolves", async () => {
      const { working, transition } = waitingForAbort();
      const player = new Player(world);
      using _standIns = standIns(player, scripted(fetchManifest, transition));

      const playing = player.play(url);
      const rejected = expect(playing).rejects.toThrow("aborted by stop");
      const signal = await working;
      const stopped = player.stop();
      await rejected;

      expect(signal.reason).toBeInstanceOf(TransitionAborted);
      expect(signal.reason).toMatchObject({
        kind: "aborted",
        message:
          "aborted by stop [SF040] Stop the work on abort and release what it acquired; expect Rejected where an abort may come.",
      });
      expect(stateVar(player.driver)).toBe(driverState.idle);
      expect((await stopped).kind).toBe(ResultKind.OK);
    });

    it("stop from active runs detach once, on the driver, and the driver is idle", async () => {
      const player = new Player(world);
      using standing = standIns(player);
      await player.play(url);
      standing.calls.length = 0;

      const result = await player.stop();

      expect(result.kind).toBe(ResultKind.OK);
      expect(standing.calls).toEqual([`${detach.id} driver`]);
      expect(stateVar(player.driver)).toBe(driverState.idle);
    });

    it("stop on a player that never played throws: no reducer takes it in driver.idle", async () => {
      const player = new Player(world);

      await expect(player.stop()).rejects.toThrow(/Signal 'stop\{\}' was ignored/);
      expect(stateVar(player.driver)).toBe(driverState.idle);
    });

    it("with every handler doing nothing, play's work answers no outcome: active commits at its end with the manifest left null", async () => {
      const entries: StateFlowLogEntry[] = [];
      const removeLogHandler = addGlobalLogHandler((entry) => entries.push(entry));
      try {
        const player = new Player(world);
        using _standIns = standIns(player);

        const result = await player.play(url);
        // Log entries are delivered after their dispatch returns.
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(result.kind).toBe(ResultKind.OK);
        expect(stateVar(player.driver)).toBe(driverState.active);
        expect(player.driver.manifest).toBeNull();
        // The temp step inside play's send; the end once the work answered, with no outcome of either handler. The end
        // told its events as it committed, so the lock's release writes no entry.
        const handled = (type: string, handlerName: string) => ({
          type,
          handlerName,
          stateName: "driver",
          result: "OK",
        });
        expect(entries.map((entry) => [entry.transition, entry.isAsync, entry.handlerResults])).toEqual([
          ["temp", false, []],
          ["final", true, [handled("transition", fetchManifest.id), handled("enter", attach.id)]],
        ]);
      } finally {
        removeLogHandler();
      }
    });
  });

  describe("session", () => {
    const cam: Track = { id: "cam" };
    const mic: Track = { id: "mic" };
    const fakeProducer: RtpProducer = { close() {}, pause() {}, resume() {} };
    const fakeSocket: WireSocket = { close() {} };

    it("addProducer puts the producer the world created into the element", async () => {
      const session = new Session(world);
      using _standIns = standIns(
        session,
        scripted(produce, async (_args, { answer }) => answer.created({ producer: Box.of(fakeProducer) })),
      );
      await session.open();

      const result = await session.addProducer("cam", cam);

      expect(result.kind).toBe(ResultKind.OK);
      expect(stateVar(session.media.producers.get("cam"))).toBe(producer.active);
      expect(session.media.producers.get("cam")?.producer?.deref()).toBe(fakeProducer);
    });

    it("addProducer whose work throws rejects with the error, once the element is failed, not creating, with the error's message as its reason", async () => {
      const session = new Session(world);
      using _standIns = standIns(
        session,
        scripted(produce, async () => {
          throw new Error("no room for cam");
        }),
      );
      await session.open();

      await expect(session.addProducer("cam", cam)).rejects.toThrow("no room for cam");

      expect(stateVar(session.media.producers.get("cam"))).toBe(producer.failed);
      // The failed is media's; the failure reaches the element the failed end enters inside it, by its `failure` row.
      expect(session.media.producers.get("cam")?.reason).toBe("no room for cam");
      expect(session.media.producers.get("cam")?.failure).toBe("error");
      expect(stateVar(session.media)).toBe(media.active);
    });

    it("addProducer the world does not answer is creating for 5000 ms, then rejects with the timeout, once the element is failed", async () => {
      const { working, transition } = waitingForAbort();
      const session = new Session(world);
      using _standIns = standIns(session, scripted(produce, transition));
      await session.open();
      vi.useFakeTimers();
      try {
        const adding = session.addProducer("cam", cam);
        // The transition is media's, whose reducer declared it.
        const rejected = expect(adding).rejects.toThrow(
          "media did not reach media.active within 5000 ms [SF035] Make the work answer sooner or raise timeoutMs; release what it acquired on abort.",
        );
        await working;

        await vi.advanceTimersByTimeAsync(4999);
        expect(stateVar(session.media.producers.get("cam"))).toBe(producer.creating);
        await vi.advanceTimersByTimeAsync(1);
        await rejected;

        expect(stateVar(session.media.producers.get("cam"))).toBe(producer.failed);
        expect(session.media.producers.get("cam")?.reason).toBe(
          "media did not reach media.active within 5000 ms [SF035] Make the work answer sooner or raise timeoutMs; release what it acquired on abort.",
        );
        expect(session.media.producers.get("cam")?.failure).toBe("timeout");
      } finally {
        vi.useRealTimers();
      }
    });

    it("addProducer on a closed session throws: no reducer takes it in media.idle", async () => {
      const session = new Session(world);
      using _standIns = standIns(session);
      await session.open();
      await session.close();

      await expect(session.addProducer("cam", cam)).rejects.toThrow(
        /Signal 'addProducer\{.*\}' was ignored: Message: no reducer for addProducer in media\.idle/,
      );
      expect(stateVar(session.media)).toBe(media.idle);
      expect(session.media.producers.size).toBe(0);
    });

    it("addProducer under a key a producer already has throws with the reducer's refusal, and the first producer stays as it was", async () => {
      const session = new Session(world);
      using _standIns = standIns(session);
      await session.open();
      await session.addProducer("cam", cam);
      const first = session.media.producers.get("cam");

      await expect(session.addProducer("cam", mic)).rejects.toThrow("cam already exists");

      expect(session.media.producers.get("cam")).toBe(first);
    });

    it("close on a session that never opened throws: no reducer takes it in media.idle", async () => {
      const session = new Session(world);

      await expect(session.close()).rejects.toThrow(/Signal 'close\{\}' was ignored/);
      expect(stateVar(session.media)).toBe(media.idle);
    });

    it("pause flips only the keyed producer's flag: it stays active, and its pauseOrResume is the step's only handler call", async () => {
      const session = new Session(world);
      using standing = standIns(session);
      await session.open();
      await session.addProducer("cam", cam);
      await session.addProducer("mic", mic);
      const before = session.media;
      standing.calls.length = 0;

      const result = await session.pause("cam");

      expect(result.kind).toBe(ResultKind.OK);
      expect(standing.calls).toEqual([`${pauseOrResume.id} media.producers[cam]`]);
      expect(stateVar(session.media.producers.get("cam"))).toBe(producer.active);
      expect(session.media.producers.get("cam")?.paused).toBe(true);
      expect(session.media.producers.get("mic")).toBe(before.producers.get("mic"));
      expect(session.media.transport).toBe(before.transport);
    });

    it("pause of a key no producer has throws: every producer's reducer ignores it, and nothing changes", async () => {
      const session = new Session(world);
      using _standIns = standIns(session);
      await session.open();
      await session.addProducer("cam", cam);
      const before = session.media;

      await expect(session.pause("mic")).rejects.toThrow("Signal 'pause{key=mic}' was ignored");

      expect(session.media).toBe(before);
    });

    it("with the session's own handlers on a world that records its producers and its socket: pause and resume make pauseOrResume pause and resume the producer, and the exits close the producers and the socket on a removal and on a close, each once its step committed, never on a pause", async () => {
      // What the session's handlers call on the world's producers, one per key, and on its socket. A close made before
      // its step committed would find the session's media still holding what it closes, and says so.
      const producerCalls: string[] = [];
      const recordingProducer = (key: string): RtpProducer => ({
        close: () =>
          producerCalls.push(session.media.producers.has(key) ? `close ${key} before the commit` : `close ${key}`),
        pause: () => producerCalls.push(`pause ${key}`),
        resume: () => producerCalls.push(`resume ${key}`),
      });
      const recordingSocket: WireSocket = {
        close: () =>
          producerCalls.push(
            stateVar(session.media.transport) === transport.open ? "close socket before the commit" : "close socket",
          ),
      };
      const session = new Session({
        ...world,
        connect: async () => recordingSocket,
        produce: async (track) => recordingProducer(track.id),
      });
      await session.open();
      await session.addProducer("cam", cam);
      await session.addProducer("mic", mic);

      await session.pause("cam");
      expect(session.media.producers.get("cam")?.paused).toBe(true);
      await session.resume("cam");
      expect(session.media.producers.get("cam")?.paused).toBe(false);
      expect(producerCalls).toEqual(["pause cam", "resume cam"]);

      await session.removeProducer("cam");
      await session.close();

      expect(producerCalls).toEqual(["pause cam", "resume cam", "close cam", "close mic", "close socket"]);
    });

    it("a close an exit handler throws in commits nothing, and the release another exit left to the commit does not run: each runs once its step commits", async () => {
      const closed: string[] = [];
      let refuse = true;
      const session = new Session(world);
      using _standIns = standIns(
        session,
        scripted(connect, async (_args, { answer }) =>
          answer.opened({ socket: Box.of({ close: () => closed.push("close socket") }) }),
        ),
        scripted(produce, async (_args, { answer }) =>
          answer.created({ producer: Box.of({ close: () => closed.push("close cam"), pause() {}, resume() {} }) }),
        ),
        // The stand-ins replace the session's own exits too, so each is scripted to release as its exit does: once the
        // step commits.
        scripted(closeProducer, ({ rtp }, { answer }) => answer.closed().onCommit(() => rtp.deref().close())),
        scripted(closeSocket, ({ socket }, { answer }) => {
          if (refuse) {
            throw new Error("not now");
          }
          return answer.disconnected().onCommit(() => socket.deref().close());
        }),
      );
      await session.open();
      await session.addProducer("cam", cam);

      // Later siblings exit first: the producers before the transport, so cam's exit has run when the transport's throws.
      await expect(session.close()).rejects.toThrow("not now");
      expect(stateVar(session.media)).toBe(media.active);
      expect(closed).toEqual([]);

      refuse = false;
      await session.close();
      expect(closed).toEqual(["close cam", "close socket"]);
    });

    it("close during addProducer aborts it: the producer's work sees the abort, addProducer rejects, close resolves, the session ends idle, and the exits run producers before the transport", async () => {
      const { working, transition } = waitingForAbort();
      const session = new Session(world);
      using standing = standIns(
        session,
        scripted(produce, (args, tools) =>
          args.track.deref().id === "mic"
            ? Promise.resolve(tools.answer.created({ producer: Box.of(fakeProducer) }))
            : transition(args, tools),
        ),
      );
      await session.open();
      await session.addProducer("mic", mic);
      standing.calls.length = 0;

      const adding = session.addProducer("cam", cam);
      const rejected = expect(adding).rejects.toThrow("aborted by close");
      const signal = await working;
      const closed = session.close();
      await rejected;

      expect(signal.reason).toBeInstanceOf(TransitionAborted);
      expect(signal.reason).toMatchObject({
        kind: "aborted",
        message:
          "aborted by close [SF040] Stop the work on abort and release what it acquired; expect Rejected where an abort may come.",
      });
      expect((await closed).kind).toBe(ResultKind.OK);
      expect(stateVar(session.media)).toBe(media.idle);
      expect(stateVar(session.media.transport)).toBe(transport.closed);
      expect(session.media.producers.size).toBe(0);
      // cam, still creating, has no exit handler; later siblings exit first: the producers before the transport.
      expect(standing.calls).toEqual([
        `${produce.id} media.producers[cam]`,
        `${closeProducer.id} media.producers[mic]`,
        `${closeSocket.id} media.transport`,
      ]);
    });

    it("open: media is opening while the transport connects, then active with the socket filled in through the transport's row of opened", async () => {
      let mediaWhileConnecting: unknown;
      const session = new Session(world);
      using _standIns = standIns(
        session,
        scripted(connect, async (_args, { answer }) => {
          mediaWhileConnecting = stateVar(session.media);
          return answer.opened({ socket: Box.of(fakeSocket) });
        }),
      );

      const result = await session.open();

      expect(mediaWhileConnecting).toBe(media.opening);
      expect(result.kind).toBe(ResultKind.OK);
      expect(stateVar(session.media)).toBe(media.active);
      expect(stateVar(session.media.transport)).toBe(transport.open);
      expect(session.media.transport.socket?.deref()).toBe(fakeSocket);
    });

    it("open whose work throws rejects with the error, once media is back in idle with its transport closed", async () => {
      const session = new Session(world);
      using _standIns = standIns(
        session,
        scripted(connect, async () => {
          throw new Error("no route");
        }),
      );

      await expect(session.open()).rejects.toThrow("no route");

      expect(stateVar(session.media)).toBe(media.idle);
      expect(stateVar(session.media.transport)).toBe(transport.closed);
    });

    it("close during open aborts it: the transport's work sees the abort, and the session ends idle", async () => {
      const { working, transition } = waitingForAbort();
      const session = new Session(world);
      using _standIns = standIns(session, scripted(connect, transition));

      const opening = session.open();
      const rejected = expect(opening).rejects.toThrow("aborted by close");
      const signal = await working;
      expect(stateVar(session.media)).toBe(media.opening);
      const closed = session.close();
      await rejected;

      expect(signal.reason).toBeInstanceOf(TransitionAborted);
      expect(signal.reason).toMatchObject({
        kind: "aborted",
        message:
          "aborted by close [SF040] Stop the work on abort and release what it acquired; expect Rejected where an abort may come.",
      });
      expect((await closed).kind).toBe(ResultKind.OK);
      expect(stateVar(session.media)).toBe(media.idle);
      expect(stateVar(session.media.transport)).toBe(transport.closed);
    });
  });
});

import { describe, expect, it } from "vitest";

import {
  applyFlow,
  DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  type InstanceOf,
  type Items,
  ok,
  rejected,
  StateResult,
  stateVar,
} from "..";

/**
 * What an exit handler's builder reads: the snapshot its node is leaving, the one the handlers of the round before saw
 * (the step's start in its first round). So `ctx.read` gives the other states, `ctx.parent` the node's parent and
 * `ctx.key` its key as they stood beside the instance the builder gets, even where the same step changes or removes
 * them. Definitions are made inside each test, because defineFlow binds once per variant.
 */
describe("exit handler arguments", () => {
  const drop = defineSignal("drop");

  /** The variant name of `instance`, `<state>.<variant>`. */
  const variantOf = (instance: unknown) => String(stateVar(instance as object));

  /**
   * A host that holds an element, and a kind whose playing declares the exit handler `stop`: its builder reads the
   * kind's id and the host's element and variant. Drop detaches the host, dropping its element, and stops the kind, in
   * one step. `stopped` gives the kind's answer to drop.
   */
  function definePlayer<E>(stopped: (kind: KindDef, s: { id: string }) => unknown = (kind, s) => kind.stopped(s)) {
    const host = defineState<{ element: E | null }>()
      .name("host")
      .signals({ drop })
      .variant("attached", { initial: true })
      .variant("detached")
      .build();
    const kind = kindShape();
    defineFlow(host.attached, { signals: { drop: (s) => host.detached({ ...s, element: null }) } });
    const playing = defineFlow(kind.playing, {
      signals: { drop: (s) => stopped(kind, s) as never },
      handlers: {
        stop: {
          on: "exit",
          args: (k, ctx) => {
            const seen = ctx.read("host") as InstanceOf<typeof host>;
            return { id: k.id, element: seen.element, host: variantOf(seen) };
          },
          outcomes: { stopped: ok() },
        },
      },
    });
    return { host, kind, playing };
  }
  const kindShape = () =>
    defineState<{ id: string }>()
      .name("kind")
      .signals({ drop })
      .variant("playing", { initial: true })
      .variant("stopped")
      .variant("broken")
      .build();
  type KindDef = ReturnType<typeof kindShape>;

  it("reads the other states as they were before the step, though the same step changes them", () => {
    const { host, kind, playing } = definePlayer<string>();
    const seen: unknown[] = [];
    const target = { host: { element: "video#1" }, kind: { id: "hls" } };
    applyFlow(target, [host, kind], (sm) =>
      sm.implement(playing.stop, (args, { answer }) => {
        seen.push(args);
        return answer.stopped();
      }),
    );

    dispatch(target, drop());

    expect(seen).toEqual([{ id: "hls", element: "video#1", host: "host.attached" }]);
    expect(variantOf(target.host)).toBe("host.detached");
  });

  it("gets a box another state drops in the same step usable: the step disposes it after the exit handler ran", () => {
    class Element {
      disposed = 0;
      [Symbol.dispose](): void {
        this.disposed += 1;
      }
    }
    const element = new Element();
    const { host, kind, playing } = definePlayer<DisposableBox<Element>>();
    const disposedInHandler: number[] = [];
    const target = { host: { element: DisposableBox.of(element) }, kind: { id: "hls" } };
    applyFlow(target, [host, kind], (sm) =>
      sm.implement(playing.stop, (args, { answer }) => {
        disposedInHandler.push((args.element as DisposableBox<Element>).deref().disposed);
        return answer.stopped();
      }),
    );

    dispatch(target, drop());

    expect(disposedInHandler).toEqual([0]);
    expect(element.disposed).toBe(1);
  });

  it("in a failed step, reads the states before the signal again, as the refused step's exit did", () => {
    // Drop stops the kind, or breaks it when the step is refused; the host's detached refuses its entry.
    const { host, kind, playing } = definePlayer<string>((k, s) => StateResult.ok(k.stopped(s), k.broken(s)));
    const hostDetached = defineFlow(host.detached, {
      handlers: { attach: { on: "enter", args: () => ({}), outcomes: { refused: rejected() } } },
    });
    const seen: unknown[] = [];
    const target = { host: { element: "video#1" }, kind: { id: "hls" } };
    applyFlow(target, [host, kind], (sm) => {
      sm.implement(playing.stop, (args, { answer }) => {
        seen.push(args);
        return answer.stopped();
      });
      sm.implement(hostDetached.attach, (_args, { answer }) => answer.refused());
    });

    dispatch(target, drop());

    expect(variantOf(target.kind)).toBe("kind.broken");
    expect(variantOf(target.host)).toBe("host.attached");
    expect(seen).toEqual([
      { id: "hls", element: "video#1", host: "host.attached" },
      { id: "hls", element: "video#1", host: "host.attached" },
    ]);
  });

  it("a nested node reads its parent as it was, when the same step moves the parent to another variant", () => {
    const swap = defineSignal("swap");
    const track = defineState<{ n: number }>().name("track").variant("a", { initial: true }).variant("b").build();
    const trackA = defineFlow(track.a, {
      handlers: {
        leave: {
          on: "exit",
          args: (_t, ctx) => ({ parent: variantOf(ctx.parent), key: ctx.key }),
          outcomes: { left: ok() },
        },
      },
    });
    const deck = defineState<{ track: InstanceOf<typeof track> }>()
      .name("deck")
      .holds({ track })
      .signals({ swap })
      .variant("on", { initial: true })
      .variant("off")
      .build();
    defineFlow(deck.on, { signals: { swap: () => deck.off({ track: track.b({ n: 1 }) }) } });
    const seen: unknown[] = [];
    const target = { deck: { track: track.a({ n: 0 }) } };
    applyFlow(target, [deck], (sm) =>
      sm.implement(trackA.leave, (args, { answer }) => {
        seen.push(args);
        return answer.left();
      }),
    );

    dispatch(target, swap());

    expect(seen).toEqual([{ parent: "deck.on", key: undefined }]);
  });

  it("an item a step removes from its parent's Items, and a node nested in it, read their parent as it was", () => {
    const remove = defineSignal<{ key: string }>("remove");
    const track = defineState<{ n: number }>().name("track").variant("a", { initial: true }).build();
    const trackA = defineFlow(track.a, {
      handlers: {
        leave: {
          on: "exit",
          args: (t, ctx) => ({ n: t.n, parent: variantOf(ctx.parent) }),
          outcomes: { left: ok() },
        },
      },
    });
    const slot = defineState<{ track: InstanceOf<typeof track> }>()
      .name("slot")
      .holds({ track })
      .variant("full", { initial: true })
      .build();
    const slotFull = defineFlow(slot.full, {
      handlers: {
        free: {
          on: "exit",
          args: (s, ctx) => {
            const rack = ctx.parent as unknown as { slots: Items<typeof slot> };
            return { n: s.track.n, inParent: rack.slots.has(ctx.key as string) };
          },
          outcomes: { freed: ok() },
        },
      },
    });
    const rack = defineState<{ slots: Items<typeof slot> }>()
      .name("rack")
      .holds({ slots: slot })
      .signals({ remove })
      .variant("open", { initial: true })
      .build();
    defineFlow(rack.open, { signals: { remove: (r, { key }) => ({ slots: r.slots.without(key) }) } });
    const seen: unknown[] = [];
    const slots = slot.items().with("s1", slot.full({ track: track.a({ n: 1 }) }));
    const target = { rack: { slots: slots.with("s2", slot.full({ track: track.a({ n: 2 }) })) } };
    applyFlow(target, [rack], (sm) => {
      sm.implement(trackA.leave, (args, { answer }) => {
        seen.push(["track", args]);
        return answer.left();
      });
      sm.implement(slotFull.free, (args, { answer }) => {
        seen.push(["slot", args]);
        return answer.freed();
      });
    });

    dispatch(target, remove({ key: "s1" }));

    // Children exit first.
    expect(seen).toEqual([
      ["track", { n: 1, parent: "slot.full" }],
      ["slot", { n: 1, inParent: true }],
    ]);
  });

  it("a declared transition's temp step reads the states before the signal, and its end and its failed end the states the temp step committed, though the end changes them", async () => {
    for (const work of ["fetched", "refused"] as const) {
      const load = defineSignal("load");
      const media = defineState<{ src: string }>()
        .name("media")
        .signals({ load })
        .variant("idle", { initial: true })
        .variant("loading", { transitional: true })
        .variant("ready", { async: true })
        .variant("failed")
        .build();
      const host = defineState<{ element: string | null }>()
        .name("host")
        .signals({ load })
        .variant("attached", { initial: true })
        .variant("detached")
        .build();
      const seen: unknown[] = [];
      const leave = {
        on: "exit",
        args: (m: { src: string }, ctx: { read(name: string): unknown }) => {
          const h = ctx.read("host") as InstanceOf<typeof host>;
          return { left: variantOf(m), element: h.element, host: variantOf(h) };
        },
        outcomes: { left: ok() },
      } as const;
      const idle = defineFlow(media.idle, {
        signals: {
          load: (m) => StateResult.transition(media.ready(m), media.loading(m), media.failed(m), { timeoutMs: 100 }),
        },
        handlers: { leave },
      });
      const loading = defineFlow(media.loading, { handlers: { leave } });
      const ready = defineFlow(media.ready, {
        handlers: {
          fetch: {
            on: "transition",
            args: () => ({}),
            outcomes: { fetched: ok<{ src: string }>().row((m, { src }) => ({ ...m, src })), refused: rejected() },
          },
        },
      });
      defineFlow(media.failed, {});
      // The temp step gives the host another element; the end detaches it.
      defineFlow(host.attached, {
        signals: { load: () => ({ element: "video#2" }) },
        takes: [{ from: () => [ready.fetch], rows: { fetched: () => host.detached({ element: null }) } }],
      });
      const target = { media: { src: "" }, host: { element: "video#1" } };
      applyFlow(target, [media, host], (sm) => {
        for (const ref of [idle.leave, loading.leave]) {
          sm.implement(ref, (args, { answer }) => {
            seen.push(args);
            return answer.left();
          });
        }
        sm.implement(ready.fetch, async (_args, { answer }) =>
          work === "fetched" ? answer.fetched({ src: "/a" }) : answer.refused(),
        );
      });

      await dispatch(target, load()).done();

      expect(variantOf(target.media), work).toBe(work === "fetched" ? "media.ready" : "media.failed");
      expect(variantOf(target.host), work).toBe(work === "fetched" ? "host.detached" : "host.attached");
      expect(seen, work).toEqual([
        { left: "media.idle", element: "video#1", host: "host.attached" },
        { left: "media.loading", element: "video#2", host: "host.attached" },
      ]);
    }
  });

  it("in a later round of a step, a node an answer removes reads the snapshot the round before ran its handlers on", () => {
    const go = defineSignal("go");
    const loader = defineState<{ n: number }>()
      .name("loader")
      .signals({ go })
      .variant("idle", { initial: true })
      .variant("busy")
      .build();
    defineFlow(loader.idle, { signals: { go: (l) => loader.busy(l) } });
    const busy = defineFlow(loader.busy, {
      handlers: {
        fetch: {
          on: "enter",
          args: () => ({}),
          outcomes: { fetched: ok<{ n: number }>().row((l, { n }) => ({ ...l, n })) },
        },
      },
    });
    const kind = kindShape();
    const playing = defineFlow(kind.playing, {
      takes: [{ from: () => [busy.fetch], rows: { fetched: (k) => kind.stopped(k) } }],
      handlers: {
        stop: {
          on: "exit",
          args: (_k, ctx) => {
            const seen = ctx.read("loader") as InstanceOf<typeof loader>;
            return { loader: variantOf(seen), n: seen.n };
          },
          outcomes: { stopped: ok() },
        },
      },
    });
    const seen: unknown[] = [];
    const target = { loader: { n: 0 }, kind: { id: "hls" } };
    applyFlow(target, [loader, kind], (sm) => {
      sm.implement(busy.fetch, (_args, { answer }) => answer.fetched({ n: 5 }));
      sm.implement(playing.stop, (args, { answer }) => {
        seen.push(args);
        return answer.stopped();
      });
    });

    dispatch(target, go());

    // The first round enters busy; its outcome's fold and the kind's answer to it make what the second round runs on,
    // where the kind exits. So the exit reads busy as the first round prepared it, before the fold.
    expect(variantOf(target.kind)).toBe("kind.stopped");
    expect(target.loader.n).toBe(5);
    expect(seen).toEqual([{ loader: "loader.busy", n: 0 }]);
  });
});

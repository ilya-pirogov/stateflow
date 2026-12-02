import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type Answers,
  applyFlow,
  Box,
  DisposableBox,
  defineFlow,
  defineSignal,
  defineState,
  dispatch,
  disposeFlow,
  type InstanceOf,
  type Items,
  isBox,
  type Moment,
  ok,
  type Result,
  ResultKind,
  rejected,
  type StateManager,
  StateResult,
} from "..";
// Types the package does not export: an implementation's answer, and the rows defineFlow takes for a variant.
import type { AnswerOf } from "../outcomes";
import type { Rows } from "../rows";

/** A resource that counts its disposals. */
class Conn {
  disposed = 0;

  [Symbol.dispose](): void {
    this.disposed += 1;
  }
}

/**
 * DisposableBox: a Box the engine owns once the flow has it. The plan refuses a face that holds one box in two places
 * or a box the engine disposed, and a transition whose temp drops a box that one of its ends holds again; after every
 * step, the boxes the step carried that the committed states do not hold are disposed, those of its handlers' outcomes
 * included; and disposeFlow disposes every box the final states hold. Definitions are made inside each test, because
 * defineFlow binds once per variant; each declares the handlers its test registers.
 */
describe("DisposableBox", () => {
  type Resource = Disposable | AsyncDisposable;
  type LinkProps = { conn: DisposableBox<Resource> | null; spare: DisposableBox<Resource> | null };

  const attach = defineSignal<{ conn: DisposableBox<Resource> }>("attach");
  const connect = defineSignal("connect");
  const rewrap = defineSignal<{ conn: Conn }>("rewrap");
  const swap = defineSignal("swap");

  /** A variant that declares no handlers: the default of every shape's handlers. */
  type NoneDeclared = Record<never, never>;
  /** The handlers as written, `H`, that defineFlow takes for a variant: what it infers its refs from. */
  type Declared = Readonly<Record<string, { readonly on: Moment }>>;
  /**
   * The handlers `H` as defineFlow takes them for the variant `V`. A helper's parameter of this type gives each
   * handler's builder and each outcome's row their types where the test writes them, as defineFlow's own does.
   */
  type HandlersOf<V, H extends Declared> = Rows<V, H>["handlers"];

  const linkShape = () =>
    defineState<LinkProps>()
      .name("link")
      .signals({ attach, connect, rewrap, swap })
      .variant("down", { initial: true })
      .variant("up")
      .build();
  type LinkDef = ReturnType<typeof linkShape>;

  /**
   * A link whose up declares the handlers `up`, with its rows, and up's refs. From down (initial), attach goes up with
   * the payload's box as conn, and connect goes up with the props as they are. In up, rewrap wraps the payload's value
   * anew as conn, and swap moves conn to spare.
   */
  function defineLink<U extends Declared = NoneDeclared>(up?: HandlersOf<LinkDef["up"], U>) {
    const link = linkShape();
    defineFlow(link.down, {
      signals: { attach: (s, { conn }) => link.up({ ...s, conn }), connect: (s) => link.up(s) },
    });
    const linkUp = defineFlow(link.up, {
      signals: {
        rewrap: (s, { conn }) => ({ ...s, conn: DisposableBox.of(conn) }),
        swap: (s) => ({ conn: null, spare: s.conn }),
      },
      handlers: up,
    });
    return { link, linkUp };
  }
  type LinkTarget = { link: InstanceOf<LinkDef> };

  /** A target of the link's flow holding `conn`, with the handlers `init` registers. */
  function makeLink(
    link: LinkDef,
    conn: DisposableBox<Resource> | null,
    init: (sm: StateManager) => void = () => {},
  ): LinkTarget {
    const target = { link: { conn, spare: null } } as unknown as LinkTarget;
    applyFlow(target, [link], init, { logHandlers: [() => {}] });

    return target;
  }

  const shift = defineSignal("shift");
  const put = defineSignal<{ conn: DisposableBox<Conn> }>("put");
  const clear = defineSignal("clear");
  const split = defineSignal<{ conn: Conn }>("split");

  const bay = defineState<{ conn: DisposableBox<Conn> | null }>()
    .name("bay")
    .variant("only", { initial: true })
    .build();
  type DockProps = { conn: DisposableBox<Conn> | null; bay: InstanceOf<typeof bay>; berths: Items<typeof bay> };

  const dockShape = () =>
    defineState<DockProps>()
      .name("dock")
      .signals({ shift, put, clear, split })
      .holds({ bay, berths: bay })
      .variant("only", { initial: true })
      .build();
  type DockDef = ReturnType<typeof dockShape>;

  /**
   * A dock whose only variant declares the handlers `only`, with its rows, which holds a box in one of four places: its
   * own conn, its nested bay, or the bay under the key a or b of its berths; and a yard, another state. Each shift
   * moves the box one place on, in that order, and from b to the yard. put sets the dock's conn to the payload's box,
   * clear empties it, and split wraps the payload's value twice, as the dock's conn and as its bay's. Returns both
   * states and only's refs.
   */
  function defineDock<O extends Declared = NoneDeclared>(only?: HandlersOf<DockDef["only"], O>) {
    const dock = dockShape();
    const yard = defineState<{ conn: DisposableBox<Conn> | null }>()
      .name("yard")
      .signals({ shift })
      .variant("only", { initial: true })
      .build();

    const dockOnly = defineFlow(dock.only, {
      signals: {
        shift: (s) => {
          if (s.conn !== null) {
            return { ...s, conn: null, bay: bay.only({ conn: s.conn }) };
          }
          if (s.bay.conn !== null) {
            return {
              ...s,
              bay: bay.only({ conn: null }),
              berths: s.berths.with("a", bay.only({ conn: s.bay.conn })),
            };
          }
          const a = s.berths.get("a");
          if (a?.conn) {
            return {
              ...s,
              berths: s.berths.with("a", bay.only({ conn: null })).with("b", bay.only({ conn: a.conn })),
            };
          }
          return { ...s, berths: s.berths.with("b", bay.only({ conn: null })) };
        },
        put: (s, { conn }) => ({ ...s, conn }),
        clear: (s) => ({ ...s, conn: null }),
        split: (s, { conn }) => ({
          ...s,
          conn: DisposableBox.of(conn),
          bay: bay.only({ conn: DisposableBox.of(conn) }),
        }),
      },
      handlers: only,
    });

    // The yard takes the box when the dock gives it up from b.
    defineFlow(yard.only, {
      signals: {
        shift: (s, _, ctx) => {
          const b = dock(ctx).berths.get("b");
          return b?.conn ? { conn: b.conn } : s;
        },
      },
    });

    return { dock, yard, dockOnly };
  }
  type DockTarget = { dock: InstanceOf<DockDef>; yard: { conn: DisposableBox<Conn> | null } };

  /** A target of the dock's flow whose dock holds `conn` and an empty bay under the key a, with `init`'s handlers. */
  function makeDock(
    { dock, yard }: Pick<ReturnType<typeof defineDock>, "dock" | "yard">,
    conn: DisposableBox<Conn> | null,
    init: (sm: StateManager) => void,
  ) {
    const target = {
      dock: { conn, bay: bay.only({ conn: null }), berths: bay.items().with("a", bay.only({ conn: null })) },
      yard: { conn: null },
    } as unknown as DockTarget;
    applyFlow(target, [dock, yard], init, { logHandlers: [() => {}] });

    return target;
  }

  const lift = defineSignal("lift");
  const hoist = defineSignal<{ conn: DisposableBox<Conn> }>("hoist");
  const stop = defineSignal("stop");

  type CraneProps = { conn: DisposableBox<Conn> | null };

  const craneShape = () =>
    defineState<CraneProps>()
      .name("crane")
      .signals({ lift, hoist, stop })
      .variant("idle", { initial: true })
      .variant("lifting")
      .variant("up", { async: true })
      .variant("failed")
      .build();
  type CraneDef = ReturnType<typeof craneShape>;

  /**
   * A crane whose lifting, up and failed declare the handlers `handlers` gives, with its rows. From idle, lift declares
   * a transition to up, an asynchronous variant, through lifting, with failed as the failed end; lifting keeps the conn
   * idle holds, or with `drop` drops it, while up and failed hold it. hoist declares that transition with the payload's
   * box as up's conn, and none in lifting and failed. In lifting, stop goes back to idle, which aborts the transition.
   * Returns the state and the refs of lifting, up and failed.
   */
  function defineCrane<
    L extends Declared = NoneDeclared,
    U extends Declared = NoneDeclared,
    F extends Declared = NoneDeclared,
  >(
    handlers: {
      lifting?: HandlersOf<CraneDef["lifting"], L>;
      up?: HandlersOf<CraneDef["up"], U>;
      failed?: HandlersOf<CraneDef["failed"], F>;
    } = {},
    drop = false,
  ) {
    const crane = craneShape();
    defineFlow(crane.idle, {
      signals: {
        lift: (s) => StateResult.transition(crane.up(s), crane.lifting(drop ? { conn: null } : s), crane.failed(s)),
        hoist: (_s, { conn }) =>
          StateResult.transition(crane.up({ conn }), crane.lifting({ conn: null }), crane.failed({ conn: null })),
      },
    });
    const craneLifting = defineFlow(crane.lifting, {
      signals: { stop: (s) => crane.idle(s) },
      handlers: handlers.lifting,
    });
    const craneUp = defineFlow(crane.up, { handlers: handlers.up });
    const craneFailed = defineFlow(crane.failed, { handlers: handlers.failed });

    return { crane, craneLifting, craneUp, craneFailed };
  }
  type CraneTarget = { crane: InstanceOf<CraneDef> };

  /** A target of the crane's flow holding `conn`, with the handlers `init` registers. */
  function makeCrane(crane: CraneDef, conn: DisposableBox<Conn> | null, init: (sm: StateManager) => void = () => {}) {
    const target = { crane: { conn } } as unknown as CraneTarget;
    applyFlow(target, [crane], init, { logHandlers: [() => {}] });

    return target;
  }

  /** An enter handler with the one outcome entered. */
  const enter = { on: "enter", args: () => ({}), outcomes: { entered: ok() } } as const;
  /** A commit handler with the one outcome announced. */
  const announce = { on: "commit", args: () => ({}), outcomes: { announced: ok() } } as const;
  /** What up's transition handler load answers: a conn and a spare. Its row sets conn and leaves the spare out. */
  type Loaded = { conn: DisposableBox<Conn>; spare: DisposableBox<Conn> };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("is a Box: Box.equals, isBox and deref treat it as one", () => {
    const conn = new Conn();
    const box = DisposableBox.of(conn);

    expect(box).toBeInstanceOf(Box);
    expect(isBox(box)).toBe(true);
    expect(box.deref()).toBe(conn);
    expect(box.equals(Box.of(conn))).toBe(true);
  });

  describe("the plan refuses, before any handler runs, with an Error that names the places", () => {
    it("a face that holds one box in two places, two wrappers of one value in two nodes included", () => {
      // Its builder reads conn, which split changes, so the handler would run if the plan accepted the step.
      const made = defineDock({
        note: { on: "update", args: (s) => ({ conn: s.conn }), outcomes: { noted: ok() } },
      });
      const ran: string[] = [];
      const target = makeDock(made, null, (sm) => {
        sm.addHandler(made.dockOnly.note, (_args, { answer }) => {
          ran.push("update");
          return answer.noted();
        });
      });
      const conn = new Conn();

      const result = dispatch(target, split({ conn }));

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toMatch(
        /^dock\.conn and dock\.bay\.conn hold Box\(Conn#\d+\) in next; a DisposableBox has one place in the states \[SF027\] Keep each DisposableBox in one prop; move it rather than copy it\.$/,
      );
      expect(ran).toEqual([]);
      expect(target.dock.conn).toBeNull();
    });

    it("a face that holds a box the engine disposed already", () => {
      const made = defineDock();
      const conn = new Conn();
      const box = DisposableBox.of(conn);
      const target = makeDock(made, box, () => {});

      dispatch(target, clear());
      expect(conn.disposed).toBe(1);

      const result = dispatch(target, put({ conn: box }));

      expect(result.error?.message).toMatch(
        /^dock\.conn holds Box\(Conn#\d+\) in next, which the engine disposed already \[SF028\] Make a new box for the resource instead of reusing the disposed one\.$/,
      );
      expect(target.dock.conn).toBeNull();
      expect(conn.disposed).toBe(1);
    });

    it("a declared transition whose temp drops a box the committed states hold while its next holds it again", () => {
      const { crane, craneLifting } = defineCrane({ lifting: { enter } }, true);
      const ran: string[] = [];
      const conn = new Conn();
      const target = makeCrane(crane, DisposableBox.of(conn), (sm) => {
        sm.addHandler(craneLifting.enter, (_args, { answer }) => {
          ran.push("lifting");
          return answer.entered();
        });
      });

      const result = dispatch(target, lift());

      expect(result.error?.message).toMatch(
        /^crane\.conn holds Box\(Conn#\d+\) at the end of the transition, which the temp drops from crane\.conn; the temp's commit disposes it \[SF026\] Keep the box in the temp too, or give the end a new box\.$/,
      );
      expect(ran).toEqual([]);
      expect(String(target.crane)).toMatch(/^crane\.idle/);
      expect(conn.disposed).toBe(0);
    });

    it("an abort whose failed step would hold one box in two places: the failed of the transition it aborts and another state's failed", async () => {
      vi.useFakeTimers();
      const go = defineSignal("go");
      const halt = defineSignal("halt");
      const conn = new Conn();

      // The crane's transition wraps conn in its failed; the yard's answer to halt wraps it again in its own failed.
      const crane = defineState<{ conn: DisposableBox<Conn> | null }>()
        .name("crane")
        .signals({ go, halt })
        .variant("idle", { initial: true })
        .variant("lifting", { transitional: true })
        .variant("up", { async: true })
        .variant("failed")
        .build();
      const yard = defineState<{ conn: DisposableBox<Conn> | null }>()
        .name("yard")
        .signals({ halt })
        .variant("empty", { initial: true })
        .variant("busy")
        .variant("broken")
        .build();
      defineFlow(crane.idle, {
        signals: {
          go: (s) =>
            StateResult.transition(crane.up(s), crane.lifting(s), crane.failed({ conn: DisposableBox.of(conn) })),
        },
      });
      defineFlow(crane.lifting, { signals: { halt: () => crane.idle({ conn: null }) } });
      const craneUp = defineFlow(crane.up, {
        handlers: { work: { on: "transition", args: () => ({}), outcomes: { worked: ok() } } },
      });
      defineFlow(yard.empty, {
        signals: { halt: (s) => StateResult.ok(yard.busy(s), yard.broken({ conn: DisposableBox.of(conn) })) },
      });

      const target = { crane: { conn: null }, yard: { conn: null } } as unknown as {
        crane: InstanceOf<typeof crane>;
        yard: InstanceOf<typeof yard>;
      };
      applyFlow(
        target,
        [crane, yard],
        (sm) => {
          sm.addHandler(craneUp.work, () => new Promise<never>(() => {}));
        },
        { logHandlers: [() => {}] },
      );
      void dispatch(target, go()).done();
      await vi.advanceTimersByTimeAsync(0);

      const result = dispatch(target, halt(), { abort: true });

      expect(result.error?.message).toMatch(
        /^crane\.conn and yard\.conn hold Box\(Conn#\d+\) in the failed step; a DisposableBox has one place in the states \[SF027\] Keep each DisposableBox in one prop; move it rather than copy it\.; the transition continues \[SF039\] Fix the reducer's error named in the message\.$/,
      );
      expect([String(target.crane), String(target.yard)]).toEqual(["crane.lifting(conn=N)", "yard.empty(conn=N)"]);
    });
  });

  // Up's enter handler open answers opened, whose data is a box; its row sets conn. Each test that declares it writes
  // it in its defineLink call, where the row's state is typed.

  describe("the fold of a step's outcomes keeps the plan's rules: before the commit, the step is refused with an Error that names the places", () => {
    const knock = defineSignal("knock");

    it("when two states' rows store one box from one outcome: the link's fold and the gate's answer", () => {
      const { link, linkUp } = defineLink({
        open: {
          on: "enter",
          args: () => ({}),
          outcomes: { opened: ok<DisposableBox<Resource>>().row((s, conn) => ({ ...s, conn })) },
        },
      });
      // A gate, another state, whose row takes the link's outcome opened and stores its box.
      const gate = defineState<{ conn: DisposableBox<Resource> | null }>()
        .name("gate")
        .signals({ knock })
        .variant("shut", { initial: true })
        .variant("open")
        .build();
      defineFlow(gate.shut, {
        takes: [{ from: () => [linkUp.open], rows: { opened: (_g, conn) => gate.open({ conn }) } }],
      });
      const placed = new Conn();
      const opened = new Conn();
      const target = { link: { conn: null, spare: null }, gate: { conn: null } } as unknown as LinkTarget & {
        gate: InstanceOf<typeof gate>;
      };
      applyFlow(
        target,
        [link, gate],
        (sm) => {
          sm.addHandler(linkUp.open, (_args, { answer }) => answer.opened(DisposableBox.of(opened)));
        },
        { logHandlers: [() => {}] },
      );

      const result = dispatch(target, attach({ conn: DisposableBox.of(placed) }));

      expect(result.kind).toBe(ResultKind.Error);
      expect(result.error?.message).toMatch(
        /^link\.conn and gate\.conn hold Box\(Conn#\d+\) when the outcomes fold; a DisposableBox has one place in the states \[SF027\] Keep each DisposableBox in one prop; move it rather than copy it\.$/,
      );
      expect([String(target.link), String(target.gate)]).toEqual(["link.down(conn=N spare=N)", "gate.shut(conn=N)"]);

      // The refused step carried both boxes, and no state holds either.
      expect([placed.disposed, opened.disposed]).toEqual([1, 1]);
    });

    it("when an outcome places a box the engine disposed already", () => {
      // Its builder reads conn, which rewrap changes to another resource, so the handler runs.
      const { link, linkUp } = defineLink({
        relink: {
          on: "update",
          args: (s) => ({ conn: s.conn }),
          outcomes: { connected: ok<Partial<LinkProps>>().row((s, data) => ({ ...s, ...data })) },
        },
      });
      const old = new Conn();
      const fresh = new Conn();
      const stale = DisposableBox.of(old);
      const target = makeLink(link, stale, (sm) => {
        sm.addHandler(linkUp.relink, (_args, { answer }) => answer.connected({ spare: stale }));
      });
      dispatch(target, attach({ conn: DisposableBox.of(fresh) }));
      expect(old.disposed).toBe(1);

      const result = dispatch(target, rewrap({ conn: new Conn() }));

      expect(result.error?.message).toMatch(
        /^link\.spare holds Box\(Conn#\d+\) when the outcomes fold, which the engine disposed already \[SF028\] Make a new box for the resource instead of reusing the disposed one\.$/,
      );
      expect(target.link.spare).toBeNull();
      expect([old.disposed, fresh.disposed]).toEqual([1, 0]);
    });

    it("at a transition's end, when two states' rows store one box from the work's outcome: the end goes to failed", async () => {
      vi.useFakeTimers();
      const { crane, craneUp } = defineCrane({
        up: {
          load: {
            on: "transition",
            args: () => ({}),
            outcomes: { loaded: ok<Loaded>().row((s, { conn }) => ({ ...s, conn })) },
          },
        },
      });
      const hook = defineState<{ conn: DisposableBox<Conn> | null }>()
        .name("hook")
        .signals({ knock })
        .variant("empty", { initial: true })
        .variant("full")
        .build();
      defineFlow(hook.empty, {
        takes: [{ from: () => [craneUp.load], rows: { loaded: (_h, { conn }) => hook.full({ conn }) } }],
      });

      const conn = new Conn();
      const spare = new Conn();
      const target = { crane: { conn: null }, hook: { conn: null } } as unknown as CraneTarget & {
        hook: InstanceOf<typeof hook>;
      };
      applyFlow(
        target,
        [crane, hook],
        (sm) => {
          sm.addHandler(craneUp.load, async (_args, { answer }) =>
            answer.loaded({ conn: DisposableBox.of(conn), spare: DisposableBox.of(spare) }),
          );
        },
        { logHandlers: [() => {}] },
      );

      const done = dispatch(target, lift()).done();
      await vi.advanceTimersByTimeAsync(0);
      const outcome = await done;

      expect(outcome.error?.message).toMatch(
        /^crane\.conn and hook\.conn hold Box\(Conn#\d+\) when the outcomes fold; a DisposableBox has one place in the states \[SF027\] Keep each DisposableBox in one prop; move it rather than copy it\.$/,
      );
      expect([String(target.crane), String(target.hook)]).toEqual(["crane.failed(conn=N)", "hook.empty(conn=N)"]);
      expect([conn.disposed, spare.disposed]).toEqual([1, 1]);
    });

    it("at a transition's end with nothing to fold, when the temp step's outcome folded over the box next holds again: the end is refused and goes to failed", () => {
      const swing = defineSignal("swing");
      const jib = defineState<{ conn: DisposableBox<Conn> | null }>()
        .name("jib")
        .signals({ swing })
        .variant("idle", { initial: true })
        .variant("swinging")
        .variant("out")
        .variant("failed")
        .build();

      // Temp keeps the box idle holds and next holds it again, which the plan accepts; failed holds none.
      defineFlow(jib.idle, {
        signals: { swing: (s) => StateResult.transition(jib.out(s), jib.swinging(s), jib.failed({ conn: null })) },
      });
      const jibSwinging = defineFlow(jib.swinging, {
        handlers: {
          swap: {
            on: "enter",
            args: () => ({}),
            outcomes: { swapped: ok<DisposableBox<Conn>>().row((s, conn) => ({ ...s, conn })) },
          },
        },
      });

      const held = new Conn();
      const swapped = new Conn();
      const target = { jib: { conn: DisposableBox.of(held) } } as unknown as { jib: InstanceOf<typeof jib> };
      applyFlow(
        target,
        [jib],
        (sm) => {
          // The temp step swaps the box out, so the temp's commit disposes the one next holds.
          sm.addHandler(jibSwinging.swap, (_args, { answer }) => answer.swapped(DisposableBox.of(swapped)));
        },
        { logHandlers: [() => {}] },
      );

      // out is not asynchronous, so the transition has no work and its end runs inside the call.
      const result = dispatch(target, swing());

      expect(result.error?.message).toMatch(
        /^jib\.conn holds Box\(Conn#\d+\) at the end of the transition, which the engine disposed already \[SF028\] Make a new box for the resource instead of reusing the disposed one\.$/,
      );
      expect(String(target.jib)).toBe("jib.failed(conn=N)");
      expect([held.disposed, swapped.disposed]).toEqual([1, 1]);
    });
  });

  describe("the fold of a step's outcomes is accepted when each box keeps one place", () => {
    it.each<[string, (s: LinkProps) => Partial<LinkProps>, keyof LinkProps]>([
      ["a fold that keeps the box where its node holds it", (s) => ({ conn: s.conn }), "conn"],
      ["a fold that moves the box to another prop of its node", (s) => ({ conn: null, spare: s.conn }), "spare"],
    ])("%s", (_what, data, place) => {
      const { link, linkUp } = defineLink({
        fold: {
          on: "enter",
          args: (s) => ({ props: s }),
          outcomes: { connected: ok<Partial<LinkProps>>().row((s, data) => ({ ...s, ...data })) },
        },
      });
      const conn = new Conn();
      const target = makeLink(link, null, (sm) => {
        sm.addHandler(linkUp.fold, ({ props }, { answer }) => answer.connected(data(props)));
      });

      expect(dispatch(target, attach({ conn: DisposableBox.of(conn) })).kind).toBe(ResultKind.OK);

      expect(target.link[place]?.deref()).toBe(conn);
      expect(conn.disposed).toBe(0);
    });
  });

  describe("the plan accepts, and nothing is disposed", () => {
    it("a box moved into a nested state, to a key of an Items, to another key, to another state, and to another prop of its node", () => {
      const made = defineDock();
      const conn = new Conn();
      const target = makeDock(made, DisposableBox.of(conn), () => {});

      for (const hop of ["into the bay", "to berth a", "to berth b", "to the yard"]) {
        expect(dispatch(target, shift()).kind, hop).toBe(ResultKind.OK);
      }

      expect(target.dock.berths.get("b")?.conn).toBeNull();
      expect(target.yard.conn?.deref()).toBe(conn);
      expect(conn.disposed).toBe(0);

      const { link } = defineLink();
      const kept = new Conn();
      const linked = makeLink(link, null);
      dispatch(linked, attach({ conn: DisposableBox.of(kept) }));

      expect(dispatch(linked, swap()).kind).toBe(ResultKind.OK);
      expect(linked.link.spare?.deref()).toBe(kept);
      expect(kept.disposed).toBe(0);
    });

    it("a value wrapped anew in place of its box", () => {
      const { link } = defineLink();
      const conn = new Conn();
      const target = makeLink(link, null);
      dispatch(target, attach({ conn: DisposableBox.of(conn) }));
      const old = target.link.conn;

      expect(dispatch(target, rewrap({ conn })).kind).toBe(ResultKind.OK);

      expect(target.link.conn).not.toBe(old);
      expect(target.link.conn?.deref()).toBe(conn);
      expect(conn.disposed).toBe(0);
    });

    it("a declared transition whose temp keeps the box the committed states hold, through to its next", () => {
      const { crane } = defineCrane();
      const conn = new Conn();
      const target = makeCrane(crane, DisposableBox.of(conn));

      // No transition handler: the end runs inside the call.
      expect(dispatch(target, lift()).kind).toBe(ResultKind.OK);

      expect(String(target.crane)).toMatch(/^crane\.up/);
      expect(target.crane.conn?.deref()).toBe(conn);
      expect(conn.disposed).toBe(0);
    });
  });

  it("after a commit, a box the committed states no longer hold is disposed at once, after every handler of the step, its commit delegates and the commit handlers included", () => {
    const { link, linkUp } = defineLink({ enter, announce });
    const old = new Conn();
    const fresh = new Conn();

    const seen: number[] = [];
    const target = makeLink(link, DisposableBox.of(old), (sm) => {
      sm.addHandler(linkUp.enter, (_args, { answer }) => {
        seen.push(old.disposed);
        return answer.entered().onCommit(() => seen.push(old.disposed));
      });
      sm.addHandler(linkUp.announce, (_args, { answer }) => {
        seen.push(old.disposed);
        return answer.announced();
      });
    });

    expect(dispatch(target, attach({ conn: DisposableBox.of(fresh) })).kind).toBe(ResultKind.OK);

    expect(seen).toEqual([0, 0, 0]);
    expect(old.disposed).toBe(1);
    expect(fresh.disposed).toBe(0);
  });

  it("a box the initial states hold under two props is disposed once when a step drops both", () => {
    const drop = defineSignal("drop");
    const twin = defineState<{ a: DisposableBox<Conn> | null; b: DisposableBox<Conn> | null }>()
      .name("twin")
      .signals({ drop })
      .variant("only", { initial: true })
      .build();
    defineFlow(twin.only, { signals: { drop: () => ({ a: null, b: null }) } });

    const conn = new Conn();
    const box = DisposableBox.of(conn);
    const target = { twin: { a: box, b: box } };
    applyFlow(target, [twin], () => {}, { logHandlers: [() => {}] });

    dispatch(target, drop());

    expect(conn.disposed).toBe(1);
  });

  /** An enter handler that refuses for "no route". */
  const route = { on: "enter", args: () => ({}), outcomes: { noRoute: rejected("no route") } } as const;

  it("a box that a reducer placed from a payload in a step a handler refuses is disposed: the flow owns it once a reducer placed it", () => {
    const { link, linkUp } = defineLink({ route });
    const conn = new Conn();
    const target = makeLink(link, null, (sm) => {
      sm.addHandler(linkUp.route, (_args, { answer }) => answer.noRoute());
    });

    expect(dispatch(target, attach({ conn: DisposableBox.of(conn) })).message).toBe("no route");

    expect(String(target.link)).toMatch(/^link\.down/);
    expect(conn.disposed).toBe(1);
  });

  it("an enter handler's outcome replaces a box: the old one is disposed after the commit only", () => {
    const { link, linkUp } = defineLink({
      replace: {
        on: "enter",
        args: () => ({}),
        outcomes: { connected: ok<Partial<LinkProps>>().row((s, data) => ({ ...s, ...data })) },
      },
      enter,
    });
    const old = new Conn();
    const fresh = new Conn();
    const seen: number[] = [];
    const target = makeLink(link, DisposableBox.of(old), (sm) => {
      sm.addHandler(linkUp.replace, (_args, { answer }) => answer.connected({ conn: DisposableBox.of(fresh) }));
      sm.addHandler(linkUp.enter, (_args, { answer }) => {
        seen.push(old.disposed);
        return answer.entered();
      });
    });

    expect(dispatch(target, connect()).kind).toBe(ResultKind.OK);

    expect(target.link.conn?.deref()).toBe(fresh);
    expect(seen).toEqual([0]);
    expect(old.disposed).toBe(1);
    expect(fresh.disposed).toBe(0);
  });

  describe("a box a reducer placed, which an outcome of the same step folds over, is disposed", () => {
    it("after the commit", () => {
      const { link, linkUp } = defineLink({
        open: {
          on: "enter",
          args: () => ({}),
          outcomes: { opened: ok<DisposableBox<Resource>>().row((s, conn) => ({ ...s, conn })) },
        },
      });
      const placed = new Conn();
      const opened = new Conn();
      const target = makeLink(link, null, (sm) => {
        sm.addHandler(linkUp.open, (_args, { answer }) => answer.opened(DisposableBox.of(opened)));
      });

      expect(dispatch(target, attach({ conn: DisposableBox.of(placed) })).kind).toBe(ResultKind.OK);

      expect(target.link.conn?.deref()).toBe(opened);
      expect([placed.disposed, opened.disposed]).toEqual([1, 0]);
    });

    it("when a later round of the step refuses", () => {
      const { link, linkUp } = defineLink({
        open: {
          on: "enter",
          args: () => ({}),
          outcomes: { opened: ok<DisposableBox<Resource>>().row((s, conn) => ({ ...s, conn })) },
        },
      });
      const knock = defineSignal("knock");

      // A gate, another state, opens when the link's outcome opened folds; its open refuses, in the step's second
      // round.
      const gate = defineState<{ open: boolean }>()
        .name("gate")
        .signals({ knock })
        .variant("shut", { initial: true })
        .variant("open")
        .build();
      defineFlow(gate.shut, {
        takes: [{ from: () => [linkUp.open], rows: { opened: () => gate.open({ open: true }) } }],
      });
      const gateOpen = defineFlow(gate.open, {
        handlers: { stick: { on: "enter", args: () => ({}), outcomes: { stuck: rejected("gate stuck") } } },
      });

      const placed = new Conn();
      const opened = new Conn();
      const target = { link: { conn: null, spare: null }, gate: { open: false } } as unknown as LinkTarget & {
        gate: InstanceOf<typeof gate>;
      };
      applyFlow(
        target,
        [link, gate],
        (sm) => {
          sm.addHandler(linkUp.open, (_args, { answer }) => answer.opened(DisposableBox.of(opened)));
          sm.addHandler(gateOpen.stick, (_args, { answer }) => answer.stuck());
        },
        { logHandlers: [() => {}] },
      );

      expect(dispatch(target, attach({ conn: DisposableBox.of(placed) })).message).toBe("gate stuck");

      expect(String(target.link)).toMatch(/^link\.down/);
      expect([placed.disposed, opened.disposed]).toEqual([1, 1]);
    });

    it("by a later round, after the commit: another state's row placed it in an earlier round", () => {
      const { link, linkUp } = defineLink({
        open: {
          on: "enter",
          args: () => ({}),
          outcomes: { opened: ok<DisposableBox<Resource>>().row((s, conn) => ({ ...s, conn })) },
        },
      });
      const knock = defineSignal("knock");
      const first = new Conn();
      const second = new Conn();

      // A gate, another state, answers the link's outcome opened with a box of its own; its open's outcome swapped
      // replaces that box in the step's second round.
      const gate = defineState<{ conn: DisposableBox<Conn> | null }>()
        .name("gate")
        .signals({ knock })
        .variant("shut", { initial: true })
        .variant("open")
        .build();
      defineFlow(gate.shut, {
        takes: [{ from: () => [linkUp.open], rows: { opened: () => gate.open({ conn: DisposableBox.of(first) }) } }],
      });
      const gateOpen = defineFlow(gate.open, {
        handlers: {
          swap: {
            on: "enter",
            args: () => ({}),
            outcomes: { swapped: ok<DisposableBox<Conn>>().row((s, conn) => ({ ...s, conn })) },
          },
        },
      });

      const target = { link: { conn: null, spare: null }, gate: { conn: null } } as unknown as LinkTarget & {
        gate: InstanceOf<typeof gate>;
      };
      applyFlow(
        target,
        [link, gate],
        (sm) => {
          sm.addHandler(linkUp.open, (_args, { answer }) => answer.opened(DisposableBox.of(new Conn())));
          sm.addHandler(gateOpen.swap, (_args, { answer }) => answer.swapped(DisposableBox.of(second)));
        },
        { logHandlers: [() => {}] },
      );

      expect(dispatch(target, attach({ conn: DisposableBox.of(new Conn()) })).kind).toBe(ResultKind.OK);

      expect(target.gate.conn?.deref()).toBe(second);
      expect([first.disposed, second.disposed]).toEqual([1, 0]);
    });

    it("at a transition's end, after the end's commit", async () => {
      const { crane, craneUp } = defineCrane({
        up: {
          load: {
            on: "transition",
            args: () => ({}),
            outcomes: { loaded: ok<Loaded>().row((s, { conn }) => ({ ...s, conn })) },
          },
        },
      });
      const placed = new Conn();
      const loaded = new Conn();
      const target = makeCrane(crane, null, (sm) => {
        sm.addHandler(craneUp.load, async (_args, { answer }) =>
          answer.loaded({ conn: DisposableBox.of(loaded), spare: DisposableBox.of(new Conn()) }),
        );
      });

      expect((await dispatch(target, hoist({ conn: DisposableBox.of(placed) })).done()).kind).toBe(ResultKind.OK);

      expect(target.crane.conn?.deref()).toBe(loaded);
      expect([placed.disposed, loaded.disposed]).toEqual([1, 0]);
    });
  });

  // A work that never settles, so the timeout, an accepted abort or disposeFlow ends the transition.
  const hang = (): Promise<never> => new Promise<never>(() => {});

  /** A transition handler that answers worked, or jammed for "jammed". */
  const work = { on: "transition", args: () => ({}), outcomes: { worked: ok(), jammed: rejected("jammed") } } as const;
  /** A crane whose up's work is `work`, and whose entry into up refuses for "no room". */
  const defineRefusingCrane = () =>
    defineCrane({
      up: { work, settle: { on: "enter", args: () => ({}), outcomes: { noRoom: rejected("no room") } } },
    });
  type Work = ReturnType<typeof defineRefusingCrane>["craneUp"]["work"];

  it.each<[string, (answer: Answers<Work>) => Promise<AnswerOf<Work>>, (target: CraneTarget) => void]>([
    ["the work refused", (answer) => Promise.resolve(answer.jammed()), () => {}],
    ["the end step refused", (answer) => Promise.resolve(answer.worked()), () => {}],
    ["the timeout", hang, () => {}],
    ["an accepted abort", hang, (target) => dispatch(target, stop(), { abort: true })],
    ["disposeFlow", hang, (target) => disposeFlow(target)],
  ])("a box a reducer placed in a transition's next is disposed when the end does not commit: %s", async (_ending, answering, meanwhile) => {
    vi.useFakeTimers();
    const { crane, craneUp } = defineRefusingCrane();
    const placed = new Conn();
    const target = makeCrane(crane, null, (sm) => {
      sm.addHandler(craneUp.work, (_args, { answer }) => answering(answer));

      // Runs only where the end step runs.
      sm.addHandler(craneUp.settle, (_args, { answer }) => answer.noRoom());
    });

    const done = dispatch(target, hoist({ conn: DisposableBox.of(placed) })).done();
    await vi.advanceTimersByTimeAsync(0);
    meanwhile(target);
    await vi.advanceTimersByTimeAsync(500);
    await done;

    expect(placed.disposed).toBe(1);
  });

  it("a box a reducer placed in a transition's next is disposed once the failed step committed, when the temp step is refused", () => {
    const { crane, craneLifting, craneFailed } = defineCrane({
      lifting: { hook: { on: "enter", args: () => ({}), outcomes: { noHook: rejected("no hook") } } },
      failed: { announce },
    });
    const placed = new Conn();
    const seen: number[] = [];
    const target = makeCrane(crane, null, (sm) => {
      sm.addHandler(craneLifting.hook, (_args, { answer }) => answer.noHook());
      sm.addHandler(craneFailed.announce, (_args, { answer }) => {
        seen.push(placed.disposed);
        return answer.announced();
      });
    });

    expect(dispatch(target, hoist({ conn: DisposableBox.of(placed) })).message).toBe("no hook");

    expect(String(target.crane)).toMatch(/^crane\.failed/);
    expect(seen).toEqual([0]);
    expect(placed.disposed).toBe(1);
  });

  describe("a refused step's boxes go with those of the step into failed after it", () => {
    type SocketProps = { conn: DisposableBox<Conn> | null; meter: DisposableBox<Conn> | null };
    type Plugged = { conn: DisposableBox<Conn>; meter: DisposableBox<Conn> };

    const plug = defineSignal<Plugged>("plug");
    const wire = defineSignal<Plugged>("wire");
    const power = defineSignal("power");
    const retry = defineSignal("retry");

    /**
     * A socket. From empty, plug answers live with the payload's conn and meter, and dead, its failed, with the conn
     * only; wire declares the same as a transition through wiring, which holds neither. power declares a transition to
     * powered, an asynchronous variant whose work is wait, through wiring, where plug answers as from empty, so with
     * { abort: true } it aborts that transition. From dead, retry goes live with the props as they are. Entering live
     * answers powered or refuses for "no power"; dead declares an enter and a commit handler. Returns the state and the
     * refs of powered, live and dead.
     */
    function defineSocket() {
      const socket = defineState<SocketProps>()
        .name("socket")
        .signals({ plug, wire, power, retry })
        .variant("empty", { initial: true })
        .variant("wiring", { transitional: true })
        .variant("powered", { async: true })
        .variant("live")
        .variant("dead")
        .build();

      const plugIn = (_s: SocketProps, { conn, meter }: Plugged) =>
        StateResult.ok(socket.live({ conn, meter }), socket.dead({ conn, meter: null }));
      defineFlow(socket.empty, {
        signals: {
          plug: plugIn,
          wire: (_s, { conn, meter }) =>
            StateResult.transition(
              socket.live({ conn, meter }),
              socket.wiring({ conn: null, meter: null }),
              socket.dead({ conn, meter: null }),
            ),
          power: (s) => StateResult.transition(socket.powered(s), socket.wiring(s), socket.dead(s)),
        },
      });
      defineFlow(socket.wiring, { signals: { plug: plugIn } });
      const socketPowered = defineFlow(socket.powered, {
        handlers: { wait: { on: "transition", args: () => ({}), outcomes: { waited: ok() } } },
      });
      const socketLive = defineFlow(socket.live, {
        handlers: {
          light: { on: "enter", args: () => ({}), outcomes: { lit: ok(), noPower: rejected("no power") } },
        },
      });
      const socketDead = defineFlow(socket.dead, {
        signals: { retry: (s) => socket.live(s) },
        handlers: { enter, announce },
      });

      return { socket, socketPowered, socketLive, socketDead };
    }
    type SocketTarget = { socket: InstanceOf<ReturnType<typeof defineSocket>["socket"]> };

    it.each<[string, (target: SocketTarget, payload: Plugged) => Promise<Result>]>([
      [
        "a dispatch's refused step and its step into failed",
        async (target, payload) => dispatch(target, plug(payload)),
      ],
      ["a transition's refused end and its failed end", (target, payload) => dispatch(target, wire(payload)).done()],
      [
        "an accepted abort's refused step and its step into failed",
        async (target, payload) => {
          void dispatch(target, power()).done();
          await vi.advanceTimersByTimeAsync(0);
          const aborting = dispatch(target, plug(payload), { abort: true }).done();

          // The work never settles, so the abort waits out the transition's timeout.
          await vi.advanceTimersByTimeAsync(500);
          return aborting;
        },
      ],
    ])("%s: the failed commits the conn both hold, which stays, and the meter only the refused step held is disposed once, after the failed step's commit delegates and commit handlers", async (_shape, run) => {
      vi.useFakeTimers();
      const { socket, socketPowered, socketLive, socketDead } = defineSocket();
      const conn = new Conn();
      const meter = new Conn();

      let refuse = true;
      const seen: number[] = [];
      const target = { socket: { conn: null, meter: null } } as unknown as SocketTarget;
      applyFlow(
        target,
        [socket],
        (sm) => {
          sm.addHandler(socketPowered.wait, hang);
          sm.addHandler(socketLive.light, (_args, { answer }) => (refuse ? answer.noPower() : answer.lit()));
          sm.addHandler(socketDead.enter, (_args, { answer }) =>
            answer.entered().onCommit(() => seen.push(meter.disposed)),
          );
          sm.addHandler(socketDead.announce, (_args, { answer }) => {
            seen.push(meter.disposed);
            return answer.announced();
          });
        },
        { logHandlers: [() => {}] },
      );

      const result = await run(target, { conn: DisposableBox.of(conn), meter: DisposableBox.of(meter) });

      expect(String(result)).toBe("Rejected: no power");
      expect(String(target.socket)).toMatch(/^socket\.dead\(conn=Box\(Conn#\d+\) meter=N\)$/);
      expect(seen).toEqual([0, 0]);
      expect([conn.disposed, meter.disposed]).toEqual([0, 1]);

      // A later dispatch that keeps the conn is accepted: the engine never disposed it.
      refuse = false;
      expect(dispatch(target, retry()).kind).toBe(ResultKind.OK);
      expect(target.socket.conn?.deref()).toBe(conn);
      expect(conn.disposed).toBe(0);
    });
  });

  it("when a step does not commit, the boxes it planned and those its handlers' outcomes carry are disposed, an outcome's data that is itself a box included, unless a node of the committed states holds them", () => {
    // A link of LinkProps that takes attach only, whose up declares five enter handlers: four answer outcomes that
    // carry boxes, which up's rows fold, and the fifth refuses.
    const link = defineState<LinkProps>()
      .name("link")
      .signals({ attach })
      .variant("down", { initial: true })
      .variant("up")
      .build();
    defineFlow(link.down, { signals: { attach: (s, { conn }) => link.up({ ...s, conn }) } });
    const linkUp = defineFlow(link.up, {
      handlers: {
        place: {
          on: "enter",
          args: (s) => ({ conn: s.conn }),
          outcomes: { connected: ok<Partial<LinkProps>>().row((s, data) => ({ ...s, ...data })) },
        },
        keep: {
          on: "enter",
          args: () => ({}),
          outcomes: { kept: ok<Partial<LinkProps>>().row((s, data) => ({ ...s, ...data })) },
        },
        open: {
          on: "enter",
          args: () => ({}),
          outcomes: { opened: ok<DisposableBox<Resource>>().row((s, conn) => ({ ...s, conn })) },
        },
        park: {
          on: "enter",
          args: () => ({}),
          outcomes: { parked: ok<Partial<LinkProps>>().row((s, data) => ({ ...s, ...data })) },
        },
        route,
      },
    });
    const { dock, yard } = defineDock();
    const before = new Conn();
    const placed = new Conn();
    const made = new Conn();
    const opened = new Conn();
    const elsewhere = new Conn();

    // The link holds `before`; the dock, another state, holds `elsewhere`.
    const parked = DisposableBox.of(elsewhere);
    const target = {
      link: { conn: DisposableBox.of(before), spare: null },
      dock: { conn: parked, bay: bay.only({ conn: null }), berths: bay.items() },
      yard: { conn: null },
    } as unknown as LinkTarget & DockTarget;
    applyFlow(
      target,
      [link, dock, yard],
      (sm) => {
        // conn is the box the reducer placed from the payload.
        sm.addHandler(linkUp.place, ({ conn }, { answer }) =>
          answer.connected({ conn, spare: DisposableBox.of(made) }),
        );
        // A declared handler is not given the instance its step replaces; it runs before that step commits, so the
        // target still holds that instance and its box.
        sm.addHandler(linkUp.keep, (_args, { answer }) => answer.kept({ spare: target.link.conn }));
        sm.addHandler(linkUp.open, (_args, { answer }) => answer.opened(DisposableBox.of(opened)));
        sm.addHandler(linkUp.park, (_args, { answer }) => answer.parked({ spare: parked }));
        sm.addHandler(linkUp.route, (_args, { answer }) => answer.noRoute());
      },
      { logHandlers: [() => {}] },
    );

    expect(dispatch(target, attach({ conn: DisposableBox.of(placed) })).message).toBe("no route");

    expect([before, placed, made, opened, elsewhere].map((conn) => conn.disposed)).toEqual([0, 1, 1, 1, 0]);
  });

  describe("a transition handler's outcome", () => {
    it("when the end commits, the box its row places stays, and the one it leaves out is disposed after the end's commit", async () => {
      const { crane, craneUp } = defineCrane({
        up: {
          load: {
            on: "transition",
            args: () => ({}),
            outcomes: { loaded: ok<Loaded>().row((s, { conn }) => ({ ...s, conn })) },
          },
          announce,
        },
      });
      const placed = new Conn();
      const left = new Conn();
      const seen: number[] = [];
      const target = makeCrane(crane, null, (sm) => {
        sm.addHandler(craneUp.load, async (_args, { answer }) =>
          answer.loaded({ conn: DisposableBox.of(placed), spare: DisposableBox.of(left) }),
        );
        sm.addHandler(craneUp.announce, (_args, { answer }) => {
          seen.push(left.disposed);
          return answer.announced();
        });
      });

      expect((await dispatch(target, lift()).done()).kind).toBe(ResultKind.OK);

      expect(target.crane.conn?.deref()).toBe(placed);
      expect(seen).toEqual([0]);
      expect([placed.disposed, left.disposed]).toEqual([0, 1]);
    });

    it("when the end does not commit, its boxes are disposed with no handler listening: another work refused, the timeout, an accepted abort, disposeFlow, or a result that settles after the end", async () => {
      vi.useFakeTimers();
      for (const ending of ["refused", "timeout", "aborted", "disposed", "late"] as const) {
        const { crane, craneUp } = defineCrane({
          up: {
            load: {
              on: "transition",
              args: () => ({}),
              outcomes: { loaded: ok<Loaded>().row((s, { conn }) => ({ ...s, conn })) },
            },
            work,
          },
        });
        const conn = new Conn();
        const spare = new Conn();

        // The first work settles with the boxes at once; in "late", once the second has refused.
        let settle: () => void = () => {};
        const target = makeCrane(crane, null, (sm) => {
          sm.addHandler(craneUp.load, (_args, { answer }) => {
            const result = answer.loaded({ conn: DisposableBox.of(conn), spare: DisposableBox.of(spare) });
            if (ending !== "late") {
              return Promise.resolve(result);
            }
            return new Promise((resolve) => {
              settle = () => resolve(result);
            });
          });
          sm.addHandler(craneUp.work, (_args, { answer }) =>
            ending === "refused" || ending === "late" ? Promise.resolve(answer.jammed()) : hang(),
          );
        });

        const done = dispatch(target, lift()).done();
        await vi.advanceTimersByTimeAsync(0);
        if (ending === "aborted") {
          dispatch(target, stop(), { abort: true });
        }
        if (ending === "disposed") {
          disposeFlow(target);
        }
        await vi.advanceTimersByTimeAsync(500);
        await done;
        settle();
        await vi.advanceTimersByTimeAsync(0);

        expect([conn.disposed, spare.disposed], ending).toEqual([1, 1]);
      }
    });
  });

  it("a node's props are read as values: a getter the parser built is not called, at plan time, after a commit or at disposeFlow", () => {
    let reads = 0;
    const gauge = defineState<{ conn: DisposableBox<Resource> | null; readonly level: number }>()
      .name("gauge")
      .signals({ swap })
      .variant("only", { initial: true })
      .parser((p) => ({
        conn: (p as { conn: DisposableBox<Resource> | null }).conn,
        get level(): number {
          reads += 1;
          return 0;
        },
      }))
      .stringRepr(() => "gauge")
      .build();

    // The reducer builds its next itself, so the reads of its spread and of the build are counted before the plan's.
    let readsBuilt = -1;
    const gaugeOnly = defineFlow(gauge.only, {
      signals: {
        swap: (s) => {
          const next = gauge.only({ ...s, conn: null });
          readsBuilt = reads;
          return next;
        },
      },
      // Its builder reads conn alone, which swap changes, so the handler runs.
      handlers: { track: { on: "update", args: (g) => ({ conn: g.conn }), outcomes: { tracked: ok() } } },
    });

    const conn = new Conn();
    let readsAtCommit = -1;

    // The parser derives level, so the initial props leave it out.
    const target = { gauge: { conn: DisposableBox.of(conn) } } as unknown as { gauge: InstanceOf<typeof gauge> };
    applyFlow(
      target,
      [gauge],
      (sm) => {
        sm.addHandler(gaugeOnly.track, (_args, { answer }) =>
          answer.tracked().onCommit(() => {
            readsAtCommit = reads;
          }),
        );
      },
      { logHandlers: [() => {}] },
    );

    dispatch(target, swap());
    expect(conn.disposed).toBe(1);
    expect(readsAtCommit).toBe(readsBuilt);
    expect(reads).toBe(readsBuilt);

    disposeFlow(target);
    expect(reads).toBe(readsBuilt);
  });

  it("disposeFlow disposes every box the final states hold, a nested state's too, each once", () => {
    const leaf = defineState<{ conn: DisposableBox<Conn> }>().name("leaf").variant("only", { initial: true }).build();
    const root = defineState<{ conn: DisposableBox<Conn>; leaf: InstanceOf<typeof leaf> }>()
      .name("root")
      .holds({ leaf })
      .variant("only", { initial: true })
      .build();

    const outer = new Conn();
    const inner = new Conn();
    const target = { root: { conn: DisposableBox.of(outer), leaf: leaf.only({ conn: DisposableBox.of(inner) }) } };
    applyFlow(target, [root], () => {}, { logHandlers: [() => {}] });

    disposeFlow(target);

    expect([outer.disposed, inner.disposed]).toEqual([1, 1]);
  });

  it("an async dispose is called and not awaited; its rejection, like a sync dispose's throw, goes to console.error", async () => {
    const { link } = defineLink();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    let calls = 0;
    let reject: (reason: Error) => void = () => {};
    const slow = {
      [Symbol.asyncDispose]: (): Promise<void> => {
        calls += 1;
        return new Promise<void>((_resolve, r) => {
          reject = r;
        });
      },
    };
    const broken = {
      [Symbol.dispose]: (): void => {
        throw new Error("stuck");
      },
    };
    const target = makeLink(link, DisposableBox.of(slow));

    dispatch(target, attach({ conn: DisposableBox.of(broken) }));
    expect(calls).toBe(1);
    expect(error).not.toHaveBeenCalled();

    reject(new Error("late"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/^\[SF\/Object\] the dispose of Box\(Object#\d+\) failed:$/),
      new Error("late"),
    );

    disposeFlow(target);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(error).toHaveBeenLastCalledWith(
      expect.stringMatching(/^\[SF\/Object\] the dispose of Box\(Object#\d+\) failed:$/),
      new Error("stuck"),
    );
  });
});

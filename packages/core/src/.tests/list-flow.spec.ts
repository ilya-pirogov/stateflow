import { describe, expect, it } from "vitest";

import {
  applyFlow,
  defineFact,
  defineFlow,
  defineSignal,
  defineState,
  type InstanceOf,
  type Items,
  listHandlers,
  listStates,
  ok,
  passedByCaller,
  rejected,
  replaceHandlers,
  StateResult,
  timedOut,
} from "..";

describe("listStates and listHandlers", () => {
  const add = defineSignal<{ id: string }>("add");
  const load = defineSignal("load");
  const tick = defineSignal("tick");

  type Track = { id: string; n: number };
  const track = defineState<Track>()
    .name("track")
    .signals({ tick })
    .variant("idle", { initial: true })
    .variant("playing")
    .build();
  defineFlow(track.idle, { signals: { tick: (t) => track.playing(t) } });
  const trackPlaying = defineFlow(track.playing, {
    handlers: { start: { on: "enter", args: (t) => ({ id: t.id }), outcomes: { started: ok() } } },
  });

  type Player = { url: string; tracks: Items<typeof track> };
  const player = defineState<Player>()
    .name("player")
    .signals({ add, load, tick })
    .holds({ tracks: track })
    .variant("empty", { initial: true })
    .variant("loading", { transitional: true })
    .variant("ready", { async: true })
    .variant("failed")
    .build();
  defineFlow(player.empty, {
    signals: {
      load: (p) => StateResult.transition(player.ready(p), player.loading(p), player.failed(p)),
      add: (p, { id }) => ({ ...p, tracks: p.tracks.with(id, track.idle({ id, n: 0 })) }),
    },
    takes: [{ from: () => [playerReady.fetch], rows: { loaded: (p) => p } }],
  });
  const playerReady = defineFlow(player.ready, {
    signals: { tick: (p) => p },
    handlers: {
      fetch: {
        on: "transition",
        args: (p) => ({ url: p.url }),
        outcomes: { loaded: ok<{ url: string }>().row((p, { url }) => ({ ...p, url })) },
      },
    },
  });

  const make = () => ({ player: { url: "", tracks: track.items() } });

  it("lists a flow with nested states and an Items collection, in the caller's and the declarations' order", () => {
    // outcomeRows lists only rows written under defineFlow's `outcomes`, which these flows do not write; `takes` is
    // listed only on a variant that takes another state's outcome.
    expect(listStates([player, track])).toStrictEqual([
      {
        name: "player",
        signals: ["add", "load", "tick"],
        facts: [],
        holds: { tracks: ["track"] },
        events: [],
        variants: [
          {
            name: "empty",
            initial: true,
            transitional: false,
            async: false,
            signals: ["load", "add"],
            outcomeRows: [],
            handlers: [],
            facts: [],
            takes: [{ handler: "player.ready.fetch", outcomes: ["loaded"] }],
          },
          {
            name: "loading",
            initial: false,
            transitional: true,
            async: false,
            signals: [],
            outcomeRows: [],
            handlers: [],
            facts: [],
          },
          {
            name: "ready",
            initial: false,
            transitional: false,
            async: true,
            signals: ["tick"],
            outcomeRows: [],
            handlers: [
              {
                name: "fetch",
                id: "player.ready.fetch",
                on: "transition",
                outcomes: [{ name: "loaded", kind: "ok", row: true }],
              },
            ],
            facts: [],
          },
          {
            name: "failed",
            initial: false,
            transitional: false,
            async: false,
            signals: [],
            outcomeRows: [],
            handlers: [],
            facts: [],
          },
        ],
      },
      {
        name: "track",
        signals: ["tick"],
        facts: [],
        holds: {},
        events: [],
        variants: [
          {
            name: "idle",
            initial: true,
            transitional: false,
            async: false,
            signals: ["tick"],
            outcomeRows: [],
            handlers: [],
            facts: [],
          },
          {
            name: "playing",
            initial: false,
            transitional: false,
            async: false,
            signals: [],
            outcomeRows: [],
            handlers: [
              {
                name: "start",
                id: "track.playing.start",
                on: "enter",
                outcomes: [{ name: "started", kind: "ok", row: false }],
              },
            ],
            facts: [],
          },
        ],
      },
    ]);
  });

  it("lists variants as the definition's keys go, integer names first, and no signal mapped to undefined", () => {
    const go = defineSignal("go");
    const stop = defineSignal("stop");
    const numbered = defineState()
      .name("numbered")
      .signals({ go, stop })
      .variant("b", { initial: true })
      .variant("2")
      .variant("1")
      .build();
    // defineFlow takes undefined under a signal's name without a cast; dispatching it finds no reducer.
    defineFlow(numbered.b, { signals: { go: undefined, stop: (s) => numbered[1](s) } });
    const [listed] = listStates([numbered]);
    // The order the engine itself walks a definition's variants in: Object.keys of the definition.
    expect(listed.variants.map((v) => v.name)).toStrictEqual(Object.keys(numbered));
    expect(listed.variants.map((v) => v.name)).toStrictEqual(["1", "2", "b"]);
    expect(listed.variants.find((v) => v.name === "b")?.signals).toStrictEqual(["stop"]);
  });

  it("lists each target's own handlers when one definition is applied to two", () => {
    const a = make();
    const b = make();
    applyFlow(a, [player], (sm) =>
      sm.addHandler(playerReady.fetch, async ({ url }, { answer }) => answer.loaded({ url })),
    );
    applyFlow(b, [player], (sm) => sm.addHandler(trackPlaying.start, (_args, { answer }) => answer.started()));
    expect(listHandlers(a)).toStrictEqual([
      { variant: "player.ready", kind: "transition", name: "fetch", set: "implementation" },
      { variant: "track.playing", kind: "enter", name: "start", set: null },
    ]);
    expect(listHandlers(b)).toStrictEqual([
      { variant: "player.ready", kind: "transition", name: "fetch", set: null },
      { variant: "track.playing", kind: "enter", name: "start", set: "implementation" },
    ]);
  });

  describe("declarations", () => {
    const ping = defineSignal("ping");
    const linkLost = defineFact("linkLost");

    /** A socket nested in a link: open declares an enter handler, a background handler with a timedOut, and a call. */
    function defineSocket() {
      const socket = defineState<{ url: string }>()
        .name("socket")
        .signals({ ping })
        .facts({ linkLost })
        .variant("closed", { initial: true })
        .variant("open")
        .events({ opened: (before, after) => (before?.url !== after?.url ? after?.url : undefined) })
        .build();
      defineFlow(socket.closed, {});
      const socketOpen = defineFlow(socket.open, {
        signals: { ping: () => StateResult.call("sendPing", { n: 1 }) },
        facts: { linkLost: (s) => socket.closed(s) },
        handlers: {
          greet: { on: "enter", args: (s) => ({ url: s.url }), outcomes: { greeted: ok(), refused: rejected() } },
          watch: {
            on: "background",
            args: () => ({}),
            outcomes: {
              seen: ok<{ at: number }>().row((s) => s),
              late: timedOut(10).row((s) => socket.closed(s)),
            },
          },
          sendPing: { on: "call", args: passedByCaller<{ n: number }>(), outcomes: { pinged: ok() } },
        },
      });
      return { socket, socketOpen };
    }

    /** A link that holds a socket, whose up variant declares a commit handler. */
    function defineLink(socket: ReturnType<typeof defineSocket>["socket"]) {
      const link = defineState<{ socket: InstanceOf<typeof socket> }>()
        .name("link")
        .holds({ socket })
        .variant("up", { initial: true })
        .build();
      defineFlow(link.up, {
        handlers: { announce: { on: "commit", args: () => ({}), outcomes: { announced: ok() } } },
      });
      return link;
    }

    it("listStates lists the states its definitions declare they hold, what each holds, its facts and events, each variant's rows by group, and its declared handlers with their ids, moments and outcomes, a timedOut with its deadline", () => {
      const { socket } = defineSocket();
      const link = defineLink(socket);

      const listed = listStates([link]);
      expect(listed.map(({ name }) => name)).toEqual(["link", "socket"]);
      const [listedLink, listedSocket] = listed;

      expect(listedLink).toMatchObject({ name: "link", holds: { socket: ["socket"] }, facts: [], events: [] });
      expect(listedLink.variants[0].handlers).toStrictEqual([
        {
          name: "announce",
          id: "link.up.announce",
          on: "commit",
          outcomes: [{ name: "announced", kind: "ok", row: false }],
        },
      ]);
      expect(listedSocket).toMatchObject({ signals: ["ping"], facts: ["linkLost"], holds: {}, events: ["opened"] });
      const open = listedSocket.variants[1];
      expect([open.signals, open.facts]).toStrictEqual([["ping"], ["linkLost"]]);
      expect(open.handlers).toStrictEqual([
        {
          name: "greet",
          id: "socket.open.greet",
          on: "enter",
          outcomes: [
            { name: "greeted", kind: "ok", row: false },
            { name: "refused", kind: "rejected", row: false },
          ],
        },
        {
          name: "watch",
          id: "socket.open.watch",
          on: "background",
          outcomes: [
            { name: "seen", kind: "ok", row: true },
            { name: "late", kind: "rejected", timeoutMs: 10, row: true },
          ],
        },
        {
          name: "sendPing",
          id: "socket.open.sendPing",
          on: "call",
          outcomes: [{ name: "pinged", kind: "ok", row: false }],
        },
      ]);
      expect(JSON.parse(JSON.stringify([listedLink, listedSocket]))).toStrictEqual([listedLink, listedSocket]);
    });

    it("listStates lists the rows under `outcomes` of a variant whose options declare its handlers as outcomeRows: its enter, update and transition handlers' outcomes first, then the others, another variant's outcome among them, and its outcomes with no row mark", () => {
      const gauge = defineState<{ v: number }>()
        .name("gauge")
        .variant("off", { initial: true })
        .variant("on", {
          handlers: {
            watch: { on: "background", args: () => ({}), outcomes: { seen: ok() } },
            read: { on: "enter", args: () => ({}), outcomes: { measured: ok<{ v: number }>() } },
          },
        })
        .build();
      defineFlow(gauge.off, { outcomes: { seen: (g) => g } });
      defineFlow(gauge.on, { outcomes: { seen: (g) => g, measured: (g, { v }) => ({ ...g, v }) } });

      const [off, on] = listStates([gauge])[0].variants;

      expect(off.outcomeRows).toStrictEqual(["seen"]);
      expect(on).toStrictEqual({
        name: "on",
        initial: false,
        transitional: false,
        async: false,
        signals: [],
        facts: [],
        outcomeRows: ["measured", "seen"],
        handlers: [
          { name: "watch", id: "gauge.on.watch", on: "background", outcomes: [{ name: "seen", kind: "ok" }] },
          { name: "read", id: "gauge.on.read", on: "enter", outcomes: [{ name: "measured", kind: "ok" }] },
        ],
      });
    });

    it("listHandlers lists every handler the flow declares, nested states' included, with what is set for it", () => {
      const { socket, socketOpen } = defineSocket();
      const link = defineLink(socket);
      const target = { link: { socket: socket.closed({ url: "" }) } };
      applyFlow(target, [link], (sm) => {
        sm.addHandler(socketOpen.greet, (_args, { answer }) => answer.greeted());
      });

      expect(listHandlers(target)).toStrictEqual([
        { variant: "link.up", kind: "commit", name: "announce", set: null },
        { variant: "socket.open", kind: "enter", name: "greet", set: "implementation" },
        { variant: "socket.open", kind: "background", name: "watch", set: null },
        { variant: "socket.open", kind: "call", name: "sendPing", set: null },
      ]);
    });

    it("listHandlers lists every declared handler as a stand-in while replaceHandlers is in force, and what was set before after its dispose", () => {
      const { socket, socketOpen } = defineSocket();
      const target = { socket: { url: "" } };
      applyFlow(target, [socket], (sm) => sm.addHandler(socketOpen.greet, (_args, { answer }) => answer.greeted()));
      const sets = () => listHandlers(target).map((entry) => entry.set);

      {
        using _standIns = replaceHandlers(target, () => () => undefined);
        expect(sets()).toStrictEqual(["stand-in", "stand-in", "stand-in"]);
      }

      expect(sets()).toStrictEqual(["implementation", null, null]);
    });
  });

  it("throws for a target with no flow, as every other call on one does", () => {
    expect(() => listHandlers({})).toThrow("doesn't contain state flows");
  });

  it("returns data that survives a JSON round trip unchanged", () => {
    const target = make();
    applyFlow(target, [player], (sm) => sm.addHandler(trackPlaying.start, (_args, { answer }) => answer.started()));
    const states = listStates([player, track]);
    const handlers = listHandlers(target);
    expect(JSON.parse(JSON.stringify(states))).toStrictEqual(states);
    expect(JSON.parse(JSON.stringify(handlers))).toStrictEqual(handlers);
  });
});

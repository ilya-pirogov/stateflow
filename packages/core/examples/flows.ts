/**
 * The engine's examples for the tools' command (packages/tools/src/flow-command.ts): the definitions their flows are
 * applied with, and a walk subject on the session's media. The builder registers no handler: Player and Session take no flow
 * config, so they cannot start from given states, and every reducer is the definitions' own, so a plain target reaches
 * every state they reach. The signals are made here by name, as the examples keep theirs to themselves.
 */
import { applyFlow, Box, defineSignal, type FlowConfig, lock } from "../src";
import { driverState, media, producer, transport } from "./examples";

export const definitions = [driverState, media];

export const subject = {
  /** A target of media on `flow`, which starts as a Session's does unless `flow.start` names media. */
  build(flow: FlowConfig): object {
    const target = { media: { transport: transport.closed({ socket: null }), producers: producer.items() } };
    applyFlow(target, [media], () => {}, flow);
    return target;
  },
  definitions,
  actions: {
    // Opening is a command: told again after an attempt that failed, it starts again, so it is a call that sends once.
    open: {
      call: async (target: object) => {
        await using send = await lock(target);
        await send(defineSignal("open")()).done();
      },
    },
    "add cam": {
      fact: () => defineSignal<Record<string, unknown>>("addProducer")({ key: "cam", track: Box.of({ id: "cam" }) }),
    },
    // Removing is a command: told again it commits again, a new collection, so it is a call that sends once.
    "remove cam": {
      call: async (target: object) => {
        await using send = await lock(target);
        await send(defineSignal<Record<string, unknown>>("removeProducer")({ key: "cam" })).done();
      },
    },
    close: { fact: () => defineSignal("close")() },
  },
  // What the walk answers the transition handlers with.
  samples: {
    facts: {},
    outcomes: {
      loaded: { manifest: { url: "a", tracks: [] } },
      noManifest: undefined,
      opened: { socket: Box.of({ close() {} }) },
      created: { producer: Box.of({ close() {}, pause() {}, resume() {} }) },
    },
  },
  invariants: {},
  stepTime: 0,
};

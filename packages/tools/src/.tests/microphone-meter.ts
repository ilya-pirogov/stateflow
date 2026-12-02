/**
 * A meter that takes, under `takes`, the outcomes of openStream, the background handler the engine's microphone
 * example declares in defineFlow. It lives outside the specs because a program leaves spec files out, and drawStates
 * reads its rows, and through its import the microphone's, from the tools' program.
 */
import { defineFlow, defineState } from "@state-flow/core";
import { microphoneLive } from "../../../core/examples/microphone/microphone.state";

/** A level meter beside the microphone: it measures once the browser opened a stream; `fallback` as the microphone's. */
export const meterState = defineState<{ fallback: boolean }>()
  .name("meter")
  .variant("idle", { initial: true })
  .variant("measuring")
  .build();

// idle: it starts measuring once the microphone's openStream opened a stream, the one asked for or the fallback
defineFlow(meterState.idle, {
  takes: [
    {
      from: () => [microphoneLive.openStream],
      rows: {
        gotStream: () => meterState.measuring({ fallback: false }),
        gotFallbackStream: () => meterState.measuring({ fallback: true }),
      },
    },
  ],
});

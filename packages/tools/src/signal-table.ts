import { listStates } from "@state-flow/core";

/**
 * Every signal of the definitions `states` against every variant of its own definition: one entry per variant and
 * signal, its `reducer` true when the variant has a row for the signal, in listStates' order: definitions as named,
 * variants as the definition walks them, signals as its signal object lists them.
 */
export function signalTable(states: Parameters<typeof listStates>[0]) {
  return listStates(states).flatMap((state) =>
    state.variants.flatMap((variant) =>
      state.signals.map((signal) => ({
        variant: `${state.name}.${variant.name}`,
        signal,
        reducer: variant.signals.includes(signal),
      })),
    ),
  );
}

/** `rows`, the entries signalTable gives, as one Markdown table in their order, `reducer` written "yes" or "no". A "|"
 * in a name is escaped, as a Markdown table cell needs. */
export function signalTableMarkdown(rows: ReturnType<typeof signalTable>): string {
  const lines = rows.map(
    (row) =>
      `| ${row.variant.replaceAll("|", "\\|")} | ${row.signal.replaceAll("|", "\\|")} | ${row.reducer ? "yes" : "no"} |`,
  );
  return ["| variant | signal | reducer |", "| --- | --- | --- |", ...lines].join("\n");
}

import { listStates } from "@state-flow/core";

/**
 * The flow report of the definitions `states`: one fact per line, every line ending in a newline, sorted by UTF-16 code
 * units, so neither the order of the definitions nor of their variants shows and a change of the model adds or removes
 * only its own lines. For each definition `<state>`, as listStates gives them:
 * - `<state> event <event>` for each event it declares;
 * - `<state> holds <prop> <held state>` for each prop its `.holds()` declares;
 * and for each of its variants `<state>.<variant>`:
 * - `<state>.<variant>`, that the variant exists;
 * - `<state>.<variant> initial`, `... transitional`, `... async`, one line per mark it has;
 * - `<state>.<variant> reducer <name>` for each row it has: of a signal, of a fact, or of an outcome or a named result,
 *   its own state's or another's (a named result it declares and has a row for has this line and the next);
 * - `<state>.<variant> result <name>` for each named result it declares;
 * - `<state>.<variant> handler <handler> <moment>` for each handler it declares, with the moment it runs at;
 * - `<state>.<variant>.<handler> outcome <outcome> <kind>` for each outcome of that handler, a timedOut's line ending
 *   in `timedOut <ms>`, its deadline.
 * Not in it: the definition's signals that no variant has a reducer for (signalTable lists them), its facts that no
 * variant has a row for, and transitions, which exist only as what a reducer returns (drawStates draws them).
 */
export function flowReport(states: Parameters<typeof listStates>[0]): string {
  const definitions = listStates(states);
  const variants = definitions.flatMap((state) =>
    state.variants.map((variant) => ({ ...variant, id: `${state.name}.${variant.name}` })),
  );
  // A handler's outcomes are listed from its id, "<state>.<variant>.<handler>" (see listStates), so they sort under its
  // variant's lines without being built inside them.
  const handlers = variants.flatMap((variant) => variant.handlers);
  const lines = [
    ...definitions.flatMap((state) => state.events.map((event) => `${state.name} event ${event}`)),
    ...definitions.flatMap((state) =>
      Object.entries(state.holds).map(([prop, held]) => `${state.name} holds ${prop} ${held}`),
    ),
    ...variants.flatMap((variant) => [
      variant.id,
      ...(["initial", "transitional", "async"] as const)
        .filter((mark) => variant[mark])
        .map((mark) => `${variant.id} ${mark}`),
      ...[...variant.signals, ...variant.facts, ...variant.outcomeRows].map((name) => `${variant.id} reducer ${name}`),
      ...variant.results.map((result) => `${variant.id} result ${result}`),
      ...variant.handlers.map((handler) => `${variant.id} handler ${handler.name} ${handler.on}`),
    ]),
    ...handlers.flatMap((handler) =>
      handler.outcomes.map(({ name, kind, timeoutMs }) =>
        timeoutMs === undefined
          ? `${handler.id} outcome ${name} ${kind}`
          : `${handler.id} outcome ${name} ${kind} timedOut ${timeoutMs}`,
      ),
    ),
  ];
  return [...lines.sort(), ""].join("\n");
}

/**
 * What differs between `checkedIn`, a report flowReport wrote earlier, and `report`, one it writes now: `added` the
 * lines only `report` has, `removed` those only `checkedIn` has, each in its text's order, and `stale` whether either
 * holds one. Lines compare as text, read with CRLF line ends (a checkout under git's autocrlf) as LF.
 */
export function reportChanges(checkedIn: string, report: string) {
  const was = checkedIn.split(/\r?\n/);
  const is = report.split("\n");
  const added = is.filter((line) => !was.includes(line));
  const removed = was.filter((line) => !is.includes(line));
  return { stale: added.length + removed.length > 0, added, removed };
}

import { listStates } from "@state-flow/core";

/**
 * The rows that `variant`, a variant as listStates lists it, has of outcomes written where their handler is named, each
 * as its handler's id and its outcome: those on the declarations of the outcomes of the handlers its defineFlow
 * declares, then those under `takes`. The tools name such a row `<handler id>:<outcome>`, since two handlers' outcomes
 * may share a name.
 */
export function rowsByHandler(
  variant: ReturnType<typeof listStates>[number]["variants"][number],
): Array<[handler: string, outcome: string]> {
  return [
    ...variant.handlers.flatMap(({ id, outcomes }) =>
      outcomes.filter(({ row }) => row === true).map(({ name }): [string, string] => [id, name]),
    ),
    ...(variant.takes ?? []).flatMap(({ handler, outcomes }) =>
      outcomes.map((outcome): [string, string] => [handler, outcome]),
    ),
  ];
}

/**
 * The flow report of the definitions `states`: one fact per line, every line ending in a newline, sorted by UTF-16 code
 * units, so neither the order of the definitions nor of their variants shows and a change of the model adds or removes
 * only its own lines. For each definition `<state>`, as listStates gives them:
 * - `<state> event <event>` for each event it declares;
 * - `<state> holds <prop> <held state>` for each state each prop its `.holds()` declares may hold;
 * and for each of its variants `<state>.<variant>`:
 * - `<state>.<variant>`, that the variant exists;
 * - `<state>.<variant> initial`, `... transitional`, `... async`, one line per mark it has;
 * - `<state>.<variant> reducer <name>` for each row it has of a signal, of a fact, or of an outcome under `outcomes`,
 *   its own state's or another's;
 * - `<state>.<variant> reducer <handler id>:<outcome>` for each row of an outcome written where its handler is named:
 *   on the declaration of an outcome of a handler its defineFlow declares, or under `takes`;
 * - `<state>.<variant> handler <handler> <moment>` for each handler it declares, with the moment it runs at;
 * - `<state>.<variant>.<handler> outcome <outcome> <kind>` for each outcome of that handler, a timedOut's line ending
 *   in `timedOut <ms>`, its deadline.
 * Not in it: the definition's signals and facts that no variant has a row for (signalTable lists the signals), and
 * transitions, which exist only as what a row returns (drawStates draws them).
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
      Object.entries(state.holds).flatMap(([prop, held]) => held.map((each) => `${state.name} holds ${prop} ${each}`)),
    ),
    ...variants.flatMap((variant) => [
      variant.id,
      ...(["initial", "transitional", "async"] as const)
        .filter((mark) => variant[mark])
        .map((mark) => `${variant.id} ${mark}`),
      ...[
        ...variant.signals,
        ...variant.facts,
        ...variant.outcomeRows,
        ...rowsByHandler(variant).map(([handler, outcome]) => `${handler}:${outcome}`),
      ].map((name) => `${variant.id} reducer ${name}`),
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

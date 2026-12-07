# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed (breaking)

- A handler is declared whole, once, in its variant's `defineFlow`, under `handlers`: its moment, its arguments'
  builder and its outcomes, each outcome with what the state does with it, its row, written on its declaration:
  `ok<{ stream: Stream }>().row((mic, { stream }) => ({ ...mic, stream }))`. An outcome that needs no
  row is its declaration alone; a missing row and a row where none is allowed do not compile. `defineFlow` returns the
  refs of the handlers it declares, `const microphoneLive = defineFlow(microphone.live, { ... })`, by which
  `sm.implement(microphoneLive.openStream, implementation)` registers one; a handler's id stays
  `<state>.<variant>.<name>`.
- `StateManager.addHandler` is now `implement`: `sm.implement(ref, implementation)`. The tools' outcome check and
  `listEffects` read `implement` calls.
- A variant takes another state's outcome under `takes: [{ from: () => [microphoneLive.openStream], rows: { gotStream:
  (meter, { stream }) => ... } }]`: the row names the handlers whose outcome it takes, and its data is typed from
  their declarations. `from` is a function, called once every module has loaded (at `applyFlow`, or at the first send
  that reaches a flow defined later), so the refs are read only after the modules that declare them have run. A
  variant takes one handler's outcome once (SF105). A node of the handler's own state in another variant takes it
  too when that variant's `takes` names the handler, which the rows by outcome name never let it.
- A failed step's row is `failure: (next, failure, ctx) => ...`, and the failure it gets names the handler whose
  refusal failed the step, `failure.handler`.
- A row asks for a call of its own variant by the handler's name, `StateResult.call("resetCanceller", { stream })`,
  checked against the calls its flow declares. `StateResult`'s type parameter is that call, `CallOf<name, args>`, which
  the entry exports for a product's declarations of a function that asks for one.
- Any two states may declare an outcome of one name: a row names the handler it takes, so nothing ties outcomes by
  their name across states.
- `listStates()` gives each outcome `row`, whether its declaration carries one, and each variant `takes`, one per
  handler an entry of its `takes` lists with the outcomes taken, empty when it takes none. `flowReport` writes a row of
  an outcome as `<state>.<variant> reducer <handler id>:<outcome>`, and `drawStates` draws one arrow per handler of a
  taken outcome.
- Removed: the variant option `handlers` and `state.variant.handlers`; `defineFlow`'s `outcomes` group and its row
  keyed `FAILURE`, with the export `FAILURE`; `StateResult.call` by a handler's ref; `declaredOutcomeNames`; the type
  `NoHandlers`; `listStates()`' `outcomeRows`; SF014 (two states declare one outcome name), SF097 (two handlers of a
  variant declare one outcome name) and SF062 (an outcome with data has no row, which now does not compile).
- `listStates()` lists `holds` as a list of state names by prop, `{ driver: ["webrtc", "hls"] }`, where it gave one
  name. `flowReport` writes a `holds` line per listed state, and `drawStates` names them in one line,
  `holds webrtc or hls in driver`.
- Tools: `walk` moves by a transition handler's outcomes. It holds the handler's call open and offers each outcome
  the handler declares as a move, `<handler id>:<outcome> at <node path>`, so it reaches the transition pending and
  each of its ends, the failed state included. Each of those outcomes needs a sample in `samples`, or the walk refuses
  to start. A walk over a flow with a declared transition therefore takes more states. A held call that the engine
  aborts is answered at once, so an accepted abort of a pending transition ends within its step. One more move per
  held call of a transition handler, `<handler id>:(deadline) at <node path>`, moves the clock to the transition's
  deadline, so one walk reaches the timeout end too. A signal sent as a fact that starts a transition again after a
  failed attempt now fails "a repeated or stale fact changes nothing": send it from a call.
- Tools: the key of a walked state names a running action once, however often it runs. An action sent again behind a
  held transition's lock no longer makes a new state each time, so such a walk reaches a fixed point.
- On a send that waits only for background handlers, `expect()` now checks the send's own kind at once, and `done()`
  still checks the final result. An expected kind the send's own result does not have throws at the call, where it
  threw at `done()`, or never when `done()` was not called. A kind only the final result has is expected on it:
  `(await result.done()).expect(...)`.
- Under a lock, the step that ends a declared transition (its next state, its failed state or an accepted abort's
  step) is a delivery point of declared events, as its temp step is: listeners hear where the work ended without
  waiting for the lock's release. Its events are in that step's log entry, so a release with nothing left to tell
  writes no `release` entry. They are decided before the step's commit delegates run. A listener of such an event may
  now run while the lock is still held: one that sends takes the lock, since a bare `dispatch()` throws (SF018).
- A background handler's answer whose outcome carries data prints as `<handler id>:<outcome>{<data>}` wherever its
  message is printed: the log entry's `signal` and `message`, `FlowChange.signal`, and the text of `expect()`'s
  error. One without data, and the answer's name (its string tag, SF064, the tools), are unchanged.
- An outcome takes no reason: `ok()`, `ok<D>(stringRepr?)`, `ignored()`, `rejected()`, `rejected<D>(stringRepr?)`; what
  it means is written in a comment on it where its name does not say it. The message of an exit, update, enter, call,
  commit or transition handler's result is the outcome's name, then `: ` and the string form of its data where the
  declaration gives one; it is the handler's line in the log, the send's `message` and the text `expect()` throws with
  when the outcome refuses the step, and a failure's `reason`. A record's `reason` is the string form alone, `undefined`
  without one. The form `Rejected(<outcome>): <reason>` is gone: an outcome declared `burntOut: rejected()` logs
  `switchOn{} - Rejected: burntOut`.
- An update handler's builder gets a row's `ctx`, `args(instance, ctx)`, as an enter handler's: it reads other states
  (`ctx.read`), the parent (`ctx.parent`) and the key (`ctx.key`), where it got `{ key }` alone. A change of another
  state the builder reads runs the handler, though its node did not change. A row that copied another state's value
  into the node only for the handler can go, and the builder reads it directly. A builder that throws now refuses
  every step, not only one that changes its node, and a failed step commits with its Error: read a value another state
  may not hold as nullable. A background handler's builder still gets `{ key }`.
- An exit handler's builder reads the states its node is leaving. It got the instance left but a `ctx` on the states
  the step went to, so a node that left in the step in which another state dropped a value it used read that value as
  dropped. Now `ctx.read` and `ctx.parent` give them as they stood beside the instance, so a box another state drops
  in that step reaches the exit handler, still usable.
- Tools: the canonical print writes an Error as `{"$error":{"message":"<message>","name":"<name>"}}`; it was a
  reference, `{"$ref":<n>}`. `replay` and `parsePrint` read it back as an Error of that name and message, not of
  its class, so a row that keeps a thrown error's text replays as recorded.
- `disposeFlow` leaves on each state property the instance committed last (a pending transition's temp), its
  `DisposableBox`es disposed; in 2.1.0 it removed the property, which then read `undefined`. `applyFlow` on a disposed
  target throws SF008, as every other call does; in 2.1.0 it threw SF010.

### Added

- `tryLock(target)` takes the lock only when the lock is free and no declared transition is pending. Otherwise it
  returns `null`, at once and without a place in the lock's queue. It serves a periodic check, which must judge on the
  states as they are at its call and skips a busy turn.
- `threw()`, an outcome a background handler may declare: the engine answers it when the handler's run fails (it or
  its builder throws, its promise rejects, or it answers what no factory made, SF053), with `{ error }`, and its row
  decides the step. A handler that declares none is unchanged. The tools' walk takes it by failing the held call; a
  replay rejects the call with the recorded error.
- A transition handler may declare `timedOut(ms)` among its outcomes, as a background handler does; it takes no row.
  Each handler of a transition's work has exactly one bound: its own `timedOut(ms)` when it declares one, and the
  transition's `timeoutMs` (given in the options, or the default 500 ms) when it declares none. A handler late past its
  own `timedOut` ends the transition at its failed with that outcome: the `failure` row gets kind `timeout`, the
  outcome's name and the handler's id, the handler's record is that outcome, and `done()` resolves Rejected; its signal
  aborts with kind `timeout`, and its late answer is dropped. A handler late past `timeoutMs` ends it as before (SF035).
  An accepted abort waits for the work no longer than the last bound of a handler of the work that has not answered. The
  tools walk a timedOut by the clock and replay it.
- A prop that holds one of several states: `.holds({ driver: [webrtcDriver, hlsDriver] })`, or `() => [...]` for
  states not built yet. It holds an instance of one of them or null, never an `Items`, and compiles only when typed
  so; SF102 names every listed state. A row that puts in an instance of another listed state exits the old node and
  enters the new one; at that position the old state's events get `(old, undefined)` and the new one's
  `(undefined, next)`.
- `ok<D>(stringRepr)` and `rejected<D>(stringRepr)`: the string form of an outcome's data, as `defineSignal`'s
  `stringRepr` is its payload's. It follows the outcome's name in the answer's message: declared
  ``blown: rejected<{ watts: number }>(({ watts }) => `${watts} W`)``, the outcome logs `Rejected: blown: 60 W`. The
  log line of a background handler's answer prints the data by it; `serializeDebug` by default. Only an outcome with
  data takes one. A form with no type argument types the data by its parameter,
  `rejected((error: Error) => error.message)`. A form that throws gives no text: the throw goes to `console.error` and
  the answer goes on.
- A call handler's answer takes commit delegates, `answer.<outcome>().onCommit(fn)`, as an exit, update, enter or
  transition handler's does.
- `{ mute: "ignored" }` on `dispatch` and a lock's `send`: no log entry when the result is Ignored, the usual entry
  for any other result.
- The type `OutcomeData<typeof handler, "name">`: the data of a handler's named outcome, of a union of handlers the
  union of theirs. A row written as a function of its own annotates its data with it, and stops compiling when the
  declaration drops the name or the data the row reads.
- Tools: `walk` on dummies. A call that a target's dummies leave open, of an unscripted transition or background
  handler the walk moves by, is held by the walk and answered by its moves, as on a target with no stand-in. A scripted
  handler answers by its script and gives no move; a call the test resolves through `pending` gives none afterwards.

### Fixed

- A labeled `lock()` opened its `console.group` even when `consoleLogHandler` was not among the flow's log handlers, so
  a flow that logs elsewhere left an empty header in the console for every labeled section. The group is now opened only
  when `consoleLogHandler` is one of the flow's handlers, the global ones included; every handler still receives the
  entries with `groupLabel` set. The same fix as 1.2.1 on the 1.x line.
- The tools: a dummy's script for a transition or a background handler may be async,
  `world.answer(handler, async (args, answer) => { await other.load(); return answer.loaded(); })`. The run time
  awaited such a script already; its type refused it.
- A declared event's payload decided before `disposeFlow` reaches its listeners, as an event due before it fired in
  2.0. 2.1.0 dropped it.
- A product that emits declarations compiles a file that exports a state. The entry now exports the types a state's
  inferred type names: `OutcomeSpec`, `TimedOutSpec`, `PassedByCaller`, `KeyContext` and `EventContext`.
  In 2.1.0 the product's compiler refused every exported state (TS2883, TS4023).
- Such a product also compiles an exported function that returns an answer, what an implementation answered or a
  send's records: the entry exports `Outcome`, `DelegatingOutcome`, `AnswerOf` and `RecordOf`.
- Such a product also compiles an export whose type holds an instance in an intersection, as an instance with more
  members or a schema library's object type has it, or an instance that `isIn` narrowed. Those types wrote out a key
  the file could not name (TS4023); the parts that hold the keys are now the exported types `InstanceBase` and
  `InVariant`.
- Tools: the package's source type-checks in a product that sets `noUncheckedIndexedAccess`. The package is published
  as TypeScript source, so a product's compiler checks it with the product's own options.
- Tools: `checkOutcomes` and `drawStates` threw a TypeError on a call written with a spread argument,
  `sm.implement(...pair)` or `defineFlow(...flow)`, and `drawStates` on a variant typed as the bare `StateVariant` and
  on a call of a definition typed as the bare `StateDefinition`. `checkOutcomes` reports such a registration as
  `unread`; `drawStates` draws such a variant's rows as not read and lists such a call as not followed.
- A lock whose only commits came from sends with `{ mute: true }` no longer writes a `release` log entry for their
  events, so a frequent muted signal no longer fills the log; the listeners still hear the events.

## [2.1.0] - 2026-11-29

A state now says what its handlers are. A variant declares each handler by name, with the moment it runs at, the
arguments it gets and the outcomes it may answer; an implementation is registered by that name and typed from the
declaration, and the engine refuses a target's first send while a declared handler has none. So the whole logic of a
product is written, and tested on generated dummies, before any real handler exists. Events, the facts the world
reports and the nested states a state may hold are declared in the state file too.

### Removed (breaking)

- `StateManager.addEnterHandler`, `addExitHandler`, `addUpdateHandler`, `addTransitionHandler` and `addCommitHandler`,
  with the types `EnterHandler`, `StateHandler`, `UpdateHandler`, `TransitionHandler` and `CommitHandler` and the
  arguments they were given (the instance, the snapshot, the instance before the step, the key). A variant declares
  its handlers (`handlers`, see Added) and `sm.addHandler(state.variant.handlers.<name>, implementation)` registers
  one; an implementation gets the arguments its declaration's builder makes (see Added).
- Named results: the variant option `results`, `variant.results.<name>(data)` and their parsers, and the factories of
  `HandlerResult` (`ok`, `ignored`, `rejected`, `error`). A handler answers one of its declared outcomes through the
  factories it is given, `answer.<outcome>(data)`, whose type is the outcome's data; a commit delegate is
  `answer.<outcome>(data).onCommit(release)`. `HandlerResult` stays exported as the result a handler's outcome
  becomes.
- The positional form `defineFlow(variant, signalReducers, resultReducers)`. `defineFlow(variant, { signals, facts,
  outcomes })` is the one form; a state with nothing to take needs no call.
- `mockHandlers`, `HandlerMocks` and `setHandlersDisabled`, the page-wide mocks and switch. A test stands in for the
  handlers of one target with `replaceHandlers` or the tools' `dummies` (see Added).
- `observe`, `watch`, `ChangePredicate` and `StateManager.defineEvent` with the target's `emit` it called, the
  dependency on `events`, the log entry's `observers` and the tap step's `fired`. A state declares its events and a
  listener hears one with `listen` (see Added); the entry and the tap step list the events a step decided under
  `events`.
- The refusal of a second transition declared in one dispatch (SF055): every node may declare one (see Changed).
- A nested state in a prop that no `.holds()` declares: it throws SF102 when the instance is built, also in a state
  with no `.holds()` (see Changed).
- `StateSignal`: its members are now `Signal`'s own.
- The error codes SF013, SF047, SF048, SF049, SF051, SF054 and SF055, with what raised them.
- Tools: `standIn(value)`, which `standInBox(name)` replaces, and `neverAnswers`, which an unscripted dummy's open call
  replaces.

### Changed (breaking)

- A declared update handler runs only when its arguments changed: when what its builder makes from the new instance
  differs by value from what it makes from the instance before (as `equalAnswers: "value"` compares props), or the
  builder throws on the instance before, which cannot show the two are the same. The new instance is a row's or the
  engine's rebuild of the node around a nested state that changed, so a change below the node that its builder reads
  runs the handler in the step that makes it. 2.0.2 ran an update handler at every new instance of its variant: a
  builder returns what its handler applies, so the handler runs when that changes.
- An outcome's fold is a change like a row's answer: what an enter, update or failed step's fold puts into a node or
  below it runs, in a further round of the same step, the update handlers there and above whose arguments it changed,
  the answering handler's own included when its builder reads what its row wrote, as for a background handler's
  answer, which is a step of its own. A step whose rounds still change arguments after 100 rounds is refused with
  SF104; a failed step commits with that error.
- `equalAnswers: "value"` holds `NaN` equal to `NaN`, where 2.0 compared by `===`; so do a handler's arguments.
- A variant may not be named `events`, `name`, `length`, `caller` or `arguments`, members the definition has already,
  as it may not be named `items` (SF091); a name written literally does not compile.
- A nested state sits only in a prop that `.holds({ <prop>: state })` declares, as an instance of that state, null or
  its `Items`. `applyFlow` reads every definition those declarations name, at any depth, and throws when two of them
  declare one outcome name (SF014), whether or not a node holds them yet.
- Events are decided at delivery points, not after every commit: at a lock's release, for every commit made while it
  was held or being taken; at once after a commit made with no lock held; and at a declared transition's temp step.
  Each compares the states of the last delivery point with the committed ones, so a node changed twice under one lock
  tells once. A release that decided events writes a log entry of its own, whose `messageKind` is `release`.
- Several reducers of one dispatch, a parent's and its child's included, may each declare a transition. Each has its
  own work, timeout and AbortSignal and ends at its own end; an end is prepared from the states committed just before
  it, and the dispatch's `done()` resolves after the last one, to the merge of their results. An abort ends the
  transitions of the pending nodes its reducers answer for (SF098 when it answers for none), and an end may not decide
  a node a waiting abort decides (SF099). A log entry's `aborted` is a list of paths.
- `listHandlers(target)` lists the declared handlers of every definition the target's flow may hold, each with its
  variant, its moment as `kind`, its name and `set`: `"implementation"`, `"stand-in"` or null.
- `listStates(definitions)` also lists the definitions their `.holds()` declare, and per definition its facts, the
  state each prop holds and its events; per variant its rows by group (`signals`, `facts`, `outcomeRows`) and its
  declared handlers with their ids, moments and outcomes, a `timedOut` with its deadline.
- The tap's `handled` is told call handlers too, with `kind` `call`; a background handler's answer comes to
  `dispatched` as a message of kind `outcome`.
- `isIn` narrows the instance's type where it answers true, and takes undefined, answering false for it.
- Reworded messages: SF001 names a listener of an event where it named an observer, SF014 and SF062 name an outcome
  and its row, SF050 names a call handler too, SF053 reads "did not answer with one of its outcomes", SF056 names a
  call among what a row of another state's outcome may not answer, SF065 says a handler answers an outcome, and SF092
  names the kind of the message, since it is raised for `.facts()` too. SF076 names the call that took the timeout,
  `StateResult.transition` or `timedOut`, and SF091 the variant's name.
- Tools: `handlersOff()` no longer turns a switch: until its scope ends, every target sent to stands in for its
  declared handlers, each answering `noOutcome`, and a target with dummies keeps them. `dryRun(target, signal, build)`
  takes no definitions, lists the declared handlers its step would call, and lists under `events` the declared events
  the step would decide. `checkPurity` runs on the same stand-ins; `walk` too, but it holds a background handler's call
  open for its answer moves (see below).
- Tools: `recordEvents(target, ...events)` takes declared events (`state.events.<name>`) and records each payload the
  target delivers as `[the event's id, payload]`; it no longer takes event names on an emitter.
- Tools: a walk's subject gives `samples`, a payload per fact and per background outcome by name; the walk moves by
  every fact a current variant has a row for and every outcome of an open background call that a row takes, and
  refuses to start while a sample is missing.
- Tools: a session record names the outcome each declared handler answered, with its data, and holds no `fired`;
  `replay` answers every declared handler from the record, a background handler's call by its node and a `timedOut` by
  moving the clock.
- Tools: `flowReport` lists per variant a line for each row, each declared handler with its moment and each of its
  outcomes with its kind, and per definition its events and what its props hold; the `result` lines go. Coverage
  measures the definitions that `.holds()` declares too, and counts a refusal item for each moment except commit and
  background at which a variant declares a handler, and an item for each fact a variant has a row for. The list of
  effects reads `addHandler` registrations, and the rule `unnamed-handler` goes: a declared handler is named by its
  declaration.

### Changed

- `dispatch()` is no longer marked deprecated: it sends without a lock, for a synchronous teardown, a send before any
  lock, and an abort of a transition another caller's lock holds.
- Tools: `replay` and `parsePrint` take the definitions the flow is applied with, typed as `listStates` takes them, and
  find the ones they hold by their `.holds()`; a nested definition need not be listed.
- The shipped `agent-guide.md` teaches declared handlers, their outcomes and events, and testing on the tools'
  dummies.
- Tools: the canonical print marks a keyed set, `"keyed":true` after `"of"`; an Items with no mark reads as a map.
  `replay` rebuilds a keyed set with the key function of the object `build` returns, which it builds once more for it,
  with no start and its handlers off; `parsePrint` takes those keyed sets as its third argument. Both throw, naming the
  definition, when they find no keyed set of it, keyed sets of it with different key functions, or one that files a
  printed item elsewhere than the print has it.

### Added

- Declared handlers: `.variant(name, { handlers: { <name>: { on, args, outcomes } } })`. `on` is the moment: `enter`,
  `update`, `exit` and `call` run inside the step before its commit, `commit` right after it, `transition` (only on an
  `{ async: true }` variant) as the work of a declared transition, and `background` with the lock free; the exported
  type `Moment` is their union. `args` builds the handler's arguments under a row's rules, from the node's instance
  and a reducer's `ctx`; an update or a background handler's builder is `args(instance, { key })`, the node's key in
  its parent's `Items`, so it reads no other state and no parent, and a value of another state reaches it through the
  node's props, by a row of the node for the same signal or for one sent under the same lock.
  `state.variant.handlers.<name>` is the handler's ref (`HandlerRef`), its id `<state>.<variant>.<name>`.
  `sm.addHandler(ref, implementation)` registers it once per target (SF094), typed by `Implementation<typeof ref>`;
  the target's first send throws naming each declared handler that has none (SF103).
- Outcomes: `ok`, `ignored` and `rejected`, each with the reason it means and the type of its data
  (`rejected<{ name: string }>("the browser refused")`), and `timedOut(ms)`, which the engine answers for a background
  handler that has not answered in time (SF100); it compiles only among a background handler's outcomes, and its
  `ms` takes what a transition's `timeoutMs` takes (SF076). An ok outcome with data folds into its node by the
  variant's row of its name, under `outcomes`; other states take an outcome by a row of its name. A rejected outcome
  of an exit, update, enter or call handler refuses its step, a transition handler's ends the transition in its
  failed, and the failed step's `FAILURE` gets its name as `outcome` and its data; a background handler's is decided
  by its row. A value no answer factory of the handler made, another handler's outcome included, is an Error at every
  moment (SF053), whether an implementation or a stand-in answered it. Two handlers of one variant may not declare one
  outcome name (SF097). `Answers` types the factories.
- Background handlers (`on: "background"`): work that does not hold the lock. It starts once the step that entered its
  variant committed; its answer is a step of its own, which the variant's row of the outcome decides and which may move
  the node. Leaving the variant aborts it (`TransitionAborted` of kind `dropped`, SF096), a step that changes its
  arguments while it runs starts it again (SF101), and an answer that comes after its run ended is dropped with its
  boxes (SF095). `done()` of the send whose step, or whose transition's end, started it resolves once its answer
  folded.
- Calls: a row answers `StateResult.call(state.variant.handlers.<name>, args)` for a handler declared
  `{ on: "call", args: passedByCaller<Args>(), outcomes }` on its own variant; the node stays as it is and the call runs
  in the step after the enter handlers. Its outcomes carry no data; a rejected one refuses the step.
- Facts: `defineFact` beside `defineSignal`, `.facts()` beside `.signals()`, and a variant's fact rows under `facts`.
  The kind is in the type: `.signals()` takes only what `defineSignal` makes, `.facts()` only what `defineFact` makes.
  The engine reduces a fact as a signal; a log entry's `messageKind` says which it took (`signal`, `fact`, `outcome`
  for a background handler's answer, or `release`). `Message` and `MessageKind` are exported.
- `Items.key`: a keyed set's key function, undefined for a map.
- `.holds({ <prop>: state })` declares the props that hold nested states; a state that holds itself names it by a
  function, `() => folder`.
- `declaredTree(definitions)`: the definitions given and those their `.holds()` declare, at any depth, each once, as a
  tool reads every definition a flow can hold.
- Declared events: `.events({ <name>: (before, after, ctx) => payload | undefined })`, and
  `listen(target, state.events.<name>, (payload, { path, key }) => ...)`, which returns a Disposable. A nested state's
  events run once per node that changed. `EventRef` types an event.
- `Result.outcomes` and `Result.outcomesOf(ref)`: the records (`OutcomeRecord`) of the outcomes a send's handlers
  answered, with the engine's records of kind `error` and `dropped`; `Result.outcomeName`, the declared outcome a
  result reports.
- `replaceHandlers(target, standIn)` stands in for every declared handler of one target until disposed, and
  `noOutcome` is what a stand-in answers to let a handler do nothing.
- Tools: `dummies(target)` stands in for every declared handler of a target with a dummy that records its calls
  (`calls`) and answers what a test scripts (`answer`); unscripted, a handler inside its step does nothing and a
  transition or background handler leaves its call open (`pending`), and a background handler's answer that
  `resolve` gives folds after it returns. A later `dummies()` or `replaceHandlers` on the target replaces them, and
  dummies made after a target's first send inside `handlersOff()` replace its stand-in. `standInBox(name)` is a
  `DisposableBox` that counts its disposals. The type `Dummies` is exported.
- Tools: `checkOutcomes(definitions, { tsconfig })` lists each outcome the definitions, and those they hold, declare
  that nothing in the program answers, a `timedOut` aside: an outcome the implementation an `addHandler` call registers
  does not answer, with the calls its walk of the code could not follow, and each outcome of a declared handler that no
  `addHandler` call registers, with `registered` empty. The walk follows a name by one rule: what a name holds is
  walked when the walked code calls it or names it, wherever it is declared, so a function or a name written in what
  a local binding holds counts only once the code names the binding, a member the sources declare is reached by its
  own name, and a name in a type is no use; a call through an alias, or of a function under parentheses or a cast, is
  read through, and a `let`, a parameter or a destructured name is listed as not followed where it is called, or where
  it is named as a value when it has an initializer and a function's type. Each finding says its `kind`: `unanswered`
  for an outcome, `unread` for an `addHandler` call inside a generic helper, which is listed with only `registered` and
  `unfollowed`.
- Tools: `drawStates(definitions, { tsconfig })` draws a Mermaid state diagram from the source: each definition's
  variants, an arrow per move a row's code makes, transitions through their temporary variants, and notes with the
  declared handlers, outcomes, events and nested states. The arrows from a variant to itself, such as each row that
  leaves it in place, are one arrow whose label lists them, since Mermaid draws only one transition from a state to
  itself.
- Tools: the types `WalkSamples` and `Build`, the function walk, replay and dryRun take to build an object of their own.

### Fixed

- Tools: `replay` rebuilt a keyed set as a map and reported differences the session never had; a session that adds to
  a keyed set now replays with no difference (see Changed).
- Tools: the inert proxy `walk` and `dryRun` put in each `DisposableBox` binds the methods it hands out, so a method
  that reads a private field of its class runs, and a method read twice is one function.

## [2.0.2] - 2026-11-19

### Changed

- A log entry lists under `observers` only the observers, events and watches that fired in the step, and those whose
  compare or predicate threw. One that was evaluated and declined is no longer listed: every event and watch is
  evaluated at every commit, so a flow with many events wrote one record per event into every entry, and the console
  handler printed each as `=> false`.

## [2.0.1] - 2026-11-18

### Changed

- The published bundle targets ES2020 again, as 1.2 did (2.0.0: ES2022). An application whose build does not
  transpile its dependencies ships the bundle as it is, and browsers without native private class members and static
  blocks, Safari before 16.4 among them, could not parse the ES2022 one. Private class fields go through helpers
  again.

### Added

- `@state-flow/tools` is published to npm at the library's version: the development tools for code built on the
  library, shipped as TypeScript source. The release workflow publishes both packages, each in its own job.

## [2.0.0] - 2026-11-17

Every effect now belongs to a state: pure reducers decide, and handlers apply. A handler never
chooses the next state: it succeeds or refuses, the reducer has already named where the state goes in
either case, and data from the world reaches props only as a handler's named result. A run with every
handler switched off therefore reaches the same variants for the same signals as a run in which every
handler and every declared transition succeeds, with the props the world would fill left at their
defaults.

### Removed (breaking)

- The statics `state`, `ignore` and `reject` of `Result` (the last two renamed `ignored` and
  `rejected`, see Changed), `Result<TData>` and its `data`.
- `Result.enqueue` and the follow-up chain: signals queued after a commit, the chain snapshot and its
  restore, the `"rollback"` FlowChange and the `enqueuedSignals` log field. A follow-up is another
  reducer's answer in the same dispatch.
- `Result`'s handler-level `transition(asyncFn, timeout)`. A reducer declares an entry that waits
  for the world instead (see Added).
- `StateManager.addRollbackHandler`. A handler's Rejected or throw still refuses the step, but no
  cleanup runs: what the handlers that ran did stays done. The reducer names where the state goes on a
  refusal (`failed`, see Added); release what a temporary state held in its exit handler, and clean up
  after a failure in the failed state's enter handler.
- `FlowChange.kind`, the `duringTransition` log field, `Result#enqueuedSignals`, `Result#waitAll`,
  `Result#withMeta`, `Result#withEnqueued`, `ResultCollector#logEnqueue`, `#merge` and `#push`, and the
  third parameter of the `ResultCollector` constructor.
- The positional `mute` argument of `dispatch` and `send`; pass `{ mute: true }`.
- The per-dispatch stack capture and what carried it: `StateFlowLogEntry.stacktrace`, `Result#stacktrace`,
  `Result#withStacktrace` and the console handler's stacktrace-viewer line. 1.2 parsed `new Error().stack`
  on every dispatch to record where the signal came from, about a third of a plain dispatch's cost.

### Changed (breaking)

- The types need TypeScript 5.6+: the handler adders use `NoInfer`, and `Items` returns `MapIterator`.
- The published bundle targets ES2022 (1.2: ES2020): private class fields ship natively instead of through
  WeakMap helpers. Node.js 18+ and current browsers run it as before.
- `Result` is abstract. A reducer returns a `StateResult` (`ok`, `transition`, `ignored`, `rejected`,
  `error`), or props or an instance of its own state bare; a handler returns a `HandlerResult` (`ok`,
  `ignored`, `rejected`, `error`, or a named result of its variant); `send()` and `dispatch()` return a
  `Result`. The `ok` and `error` statics of `Result` live on those two classes now. The exported type
  that 1.2 called `StateResult`, what a reducer may return, is `ReducerReturn`.
- `StateResult.ok` and `StateResult.transition` take instances: a reducer answers with props by
  returning them bare. A reducer that returns anything but props, an instance of its own state or a
  `StateResult` is an Error result: in 1.2, another state's instance or a bare OK threw a TypeError,
  and a promise committed an instance with no props.
- `.variant(name, { initial: true })` replaces the boolean second argument of `.variant`, and
  `.signals()` is optional: a state without signals has no signal reducers. `build()` throws for a
  variant named `items`, and for a key of `.signals()` that is not the name of the signal listed under
  it: a reducer runs for the signal whose name is its key, so a reducer under that key would never run.
- Every reducer a signal reaches runs, all on the frozen snapshot from before the signal, and their
  verdicts merge: a Rejected or Error from any reducer refuses the dispatch. 1.2 ran the states in
  order, each seeing the earlier states as the dispatch left them, and stopped at the first refusal.
- A signal that no variant takes is Ignored with the message `no reducer for <signal> in <variants>`;
  1.2 said `no handler in <variants>`.
- A reducer's third argument is a frozen `ReducerContext` (`parent`, `key`); a top-level state's
  definition called on it reads that state as it was before the signal (`power(ctx)`). A write to it
  fails (in strict-mode code it throws, which is the reducer's Error); in 1.2 a reducer could write
  `ctx`, and the write committed without that state's handlers.
- A reducer that returns the instance it was given changes nothing and runs no handler; 1.2 ran its
  update handlers.
- Merging: Error > Rejected > OK > Ignored, and of one kind the first wins, except that two Ignored
  join their messages and two Errors become one Error whose `error` is an `AggregateError` of both and
  whose message joins theirs (`"a; b"`). When the handlers of a step refuse, their failures merge in
  the order they were called, and the log entry's `finalStates` show what committed. 1.2 returned the
  phase's last failure (two Errors merged into `null; null`) and logged the refused snapshot.
- A Rejected or Error result means the signal did not reach its next state: nothing committed, or the
  failed states the reducers declared committed. As a declared transition's outcome, its temp had
  committed first.
- Nothing that is told of a commit can break it: a commit sets every state that changed before any
  observer runs, and a throw from an observer's compare or callback, or from a `subscribeFlow`
  subscriber, is reported with `console.error` and leaves the dispatch's result as it is; a compare's
  throw is also that observer's `error` in the log entry. In 1.2 a compare's throw left that state and
  the ones after it unset and made the dispatch throw, a callback's throw went uncaught, and a
  subscriber's was swallowed without a report.
- Exit handlers receive the instance they leave. Every handler also receives the previous instance as
  its third argument, and a nested state's key in its parent's `Items` as the fourth. The snapshot
  handlers receive is frozen. Enter, exit and update handlers are synchronous: a returned promise is an
  Error that refuses the step.
- A synchronous dispatch to a target, or `disposeFlow` of it, from inside its own dispatch throws; so
  does `disposeFlow` inside a reducer.
- While a transition is pending, the lock holder's sends queue behind it and are reduced in order after
  it ends, and a bare `dispatch` throws; only an abort passes. `sync()` and the release of a lock wait
  until no transition is pending, also one that an abort or a queued send started.
- `observe()` takes only variants of the target's top-level states (not a nested state's, nor one
  outside the flow), since another observer would never fire: such a call does not compile, as the
  target's type must have a prop under each variant's state name, of that state's props or a subtype
  of them, and it throws when the types let it through (a target or a variant typed `any`). A state
  instance's type carries its state's name, so two states with equal props are not one type.
- A parser must return a plain object (prototype `Object.prototype` or `null`): the engine rebuilds a
  node by copying its props without a constructor, so a class instance would lose its private fields.
- A state instance or an `Items` inside a prop's data (an array, a plain object, a `FrozenMap` or a
  `FrozenSet`, frozen or not) is refused when the instance holding it is built: a nested state goes
  directly in a prop.
- Log entries: one per commit, each with its own `dispatchOrder`, the order in which steps started. A
  declared transition writes one per commit, marked by `transition` (`"temp"`, `"final"` or
  `"failed"`), and an accepted abort's entry carries `aborted`, the path of the node whose transition
  it aborted. A refused step and its failed step are one entry. A handler result's type is `enter`,
  `exit`, `update`, `commit` or `transition`, and handler results and state changes name a nested node
  by its path (`media.producers[cam]`).

### Added

- `StateResult.transition(next, temp, failed, options?)`, returned by a reducer: an entry that waits for
  the world. All three ends are required, so a transition always has a state to hold while the work
  runs and a state to end in when it fails; the options (`timeoutMs`, default 500) come fourth only.
  `temp` commits at once, together with the dispatch's other answers (a temp that is the node's own
  instance changes nothing there). The work is every transition handler of every asynchronous variant
  the step from temp to next enters, started together with one `AbortSignal`. OK or Ignored folds the
  work's named results and commits `next`; the first Rejected, Error or throw, or the timeout, commits
  `failed` at once. A transition whose end enters no asynchronous variant, or none with a transition
  handler registered, has no work, and `next` commits inside the send. Entry is a change of variant:
  when `next` keeps temp's variant, the end step enters nothing there, so an asynchronous change of
  props goes through a temp of another variant (`active -> switching -> active`).
- The asynchronous mark, `.variant(name, { async: true })`: the variant's entry waits for the world, and
  the mark, not the registered handlers, decides it. A node enters an asynchronous variant only as the
  `next` of a declared transition: an ok answer, a temp or a failed (the aborted transition's failed end
  included) that enters one is an Error, and `applyFlow` throws for an initial instance that holds one
  at any depth. `async` together with `initial` or `transitional`
  throws when the variant is added. Only an asynchronous variant takes transition handlers:
  `addTransitionHandler` and a transition mock throw for any other, and their types refuse one.
- `addTransitionHandler(variant, fn)`: `(next, snapshot, prev, key, signal) => Promise<HandlerResult>`.
  The signal aborts whenever the work's result will not commit, and its reason is a `TransitionAborted`
  (exported) whose `kind` says why: `aborted`, an abort was accepted (`aborted by <signal>`); `timeout`,
  the work outlasted `timeoutMs` (`<path> did not reach <variant> within <ms> ms`, after `failed`
  committed); `disposed`, `disposeFlow` ran (`flow disposed`); `failed`, a handler of the work
  refused or failed, or every handler succeeded and the end step did not commit (`failed:
  <refusal>`, after `failed` committed). On every kind the handler releases what it acquired, but for
  a `DisposableBox` it returns, which the engine disposes. When `next` commits, the signal never
  aborts. What a handler returns or throws after an accepted abort is dropped and logged as `dropped
  after abort`; after a timeout, a failure or a dispose it is dropped without a report.
- `failed`, the second argument of `StateResult.ok` and the third of `StateResult.transition`: where a
  node goes when a handler refuses its entry, an instance of its state. The step into failed is the
  plain step to the failed instances from where the refused step started, and nothing is rolled back:
  it calls the handlers of the nodes it changes, so an exit the refused step made runs again where the
  failed step leaves the same instance, an enter or update runs again where the failed holds the instance
  the refused step entered or updated, and a node the failed keeps as the same instance gets no call.
  It is a floor: its own handlers cannot stop its commit, and their refusal makes the result an Error.
- `FAILURE`, an exported symbol: the key of the built-in result by which a failed state takes the
  reason of the failure. Any variant takes it, without declaring it, with a result reducer
  `[FAILURE]: (state, { reason }, ctx) => props | instance`; every node a step into failed enters or
  updates folds `{ reason }` through it before the named results of its enter handlers. `reason` is the
  refusal's message for a Rejected and its error's message for an Error. A symbol of its own, not
  from the global registry, so neither a result a variant declares by name nor a symbol user code makes
  (`Symbol.for("FAILURE")` included) collides with it.
- Variant options `{ initial, transitional, async, results }`. A transitional variant commits only as
  the temp of a declared transition: a reducer's answer that would leave a node in it is an Error, so
  the node leaves it when the transition ends. It takes no transition handler; its reducers are abort
  reducers.
- Named results: `results` declares a variant's results, each with the parser of its data; `build()`
  puts a factory per result on the variant (`driver.active.results.loaded(data)`), which only that
  variant's enter and transition handlers may return (`HandlerResult<"driver.active">`); `defineFlow`
  takes the variant's result reducers after its signal reducers, or alone for a state without signals,
  and they fold the data into the entered instance: `(next, data, ctx) => props | instance`, with a
  nested element's key as `ctx.key`.
- Nested states: a prop holding another state's instance, or an `Items` of them (`def.items()`, a map,
  or with `{ key }` a set keyed by each element). The parent decides its children; the engine diffs the
  tree by position and runs the children's handlers, exits children first and enters parents first. One
  signal reaches every reducer in the tree, a nested reducer gets `ctx.parent` and `ctx.key`, a child's
  answer lands in its parent's, and a parent that replaces or removes a child whose own reducer answered
  is an Error. One declared transition per dispatch over the whole tree.
- `send(signal, { abort: true })` and `dispatch(target, signal, { abort: true })` abort a pending
  transition. The signal's reducers run on the committed snapshot; the abort is accepted when they
  commit something and leave no transitional variant, and refused otherwise, with the transition going
  on. An accepted abort aborts the work's signal, waits for the work no longer than what is left of its
  timeout, and commits its own step; the transition's `done()` resolves to Rejected `aborted by
  <signal>`. `disposeFlow` during the transition ends it with no further commit.
- `addCommitHandler(variant, fn)`: runs right after the commit, inside the dispatch; it is not awaited,
  and a throw or a rejected promise is reported, never a failure.
- `setHandlersDisabled(true)`: no handler runs while it is on. It is read at every handler call, so it
  acts on targets set up before it changed; registrations are kept. A declared transition has no work
  meanwhile unless a transition mock is in force. Whether an entry is asynchronous is the variant's
  mark, which the switch does not change.
- `mockHandlers(variant, { enter, exit, update, transition, commit })`: replaces the handlers of one
  variant on every target until disposed, and runs whether handlers are switched off or not.
- `FlowChange.dispatchOrder`: the `dispatchOrder` of the log entry of the step that committed the
  change, so a subscriber can match every change to its entry.
- Exported `StateResult`, `HandlerResult` and `TransitionAborted` classes, `Items`, `FAILURE`, and the
  types `ReducerReturn`, `ReducerContext`, `InstanceOf`, `DispatchOptions`, `FlowConfig`,
  `TransitionOptions`, `EnterHandler`, `StateHandler`, `TransitionHandler`, `CommitHandler`,
  `HandlerMocks` and `FlowSnapshot`.

### Fixed

- A handler's refusal names that handler and the state change it refused, as in `in handler 'guard()'
  was rejected while trying to exit light`; 1.2 named the last handler of the phase, which may not have
  refused, and wrote `thrown an error` and `while tried to`.
- A value with no string form, passed to `StateResult.error` or `HandlerResult.error` or thrown by a
  handler, gives an Error result that logs safely; thrown by an exit, update or enter handler, it
  refuses the step like any throw. In 1.2, `Object.create(null)` passed to `Result`'s `error` threw, a
  handler's throw of such a value made the dispatch throw a TypeError, and logging the result of an
  Error whose `toString` throws threw.
- A handler whose context object has no prototype runs instead of making the dispatch throw a TypeError.
  The handler's name is now read once, at registration, so a context whose name cannot be read is
  refused there.
- `disposeFlow` is idempotent: a second call does nothing, so a listener of a transition's signal may
  dispose its own target. Every other call on a disposed target, a dispatch, an observer registration,
  throws a `StateFlowError` `<name> is disposed`, except a send, which answers `Rejected` with that
  message whatever its lock, a `lock()`, which resolves to such a sender (see Events, watches and
  sibling reads), and `settled`; disposing an observer registered before the teardown does nothing. In
  1.2 a second `disposeFlow`, a dispatch, an observer registration and that disposal threw a TypeError,
  and a lock was granted on the torn-down target. A target never applied throws
  `<target> doesn't contain state flows`, which 1.2 wrote `contains`.
- Disposing an observer removes only that observer. In 1.2 it also removed every other observer of the
  same variant on the same target that shared its callback.

### FAILURE carries the failure's kind

- The data of the `FAILURE` result is `{ kind, reason?, error? }`. `kind` says how the failure came
  about: `rejected`, the refusal of the step, of a transition's work or of its end step was a Rejected;
  `error`, it was an Error (a handler threw or returned one, or a named result did not fold); `timeout`,
  the work outlasted `timeoutMs`; `aborted`, an accepted abort's own step was refused and the step into
  failed ends the transition it aborted in its own failed. `reason` is as before; `error` is the
  failure's Error, on the timeout the `TransitionAborted` of kind `timeout` the work's signal aborts
  with, and absent for a Rejected.

### A handler's refusal carries data to its failed end

- `HandlerResult.rejected(message, data?)` takes a record of plain data about the refusal beside its message, so a
  failed end can decide from data a recording keeps rather than from an error's class. The failed end the refusal
  leads to gets it as `data` in the `FAILURE` result, `{ kind, reason?, error?, data? }`, from a transition handler
  and from an exit, update or enter handler alike, and with kind `aborted` when an accepted abort's own step was
  refused that way. `Result.data` holds it: a tap reads it on the handler's result, and the result of a dispatch
  that such a refusal decided holds it too. A merge keeps the winner's: the earlier of two Rejected, none when an
  Error wins. The failed end gets a frozen shallow copy, as a reducer gets a signal's payload; the engine checks
  nothing in it and prints it nowhere: result text, log entries and `finalResultData` are unchanged. A refusal
  without data gives the `FAILURE` data it gave before.

### Timers injectable through FlowConfig

- `applyFlow`'s config takes `timers`, an object with `setTimeout` and `clearTimeout` methods, which
  every timer of the flow goes through: a declared transition's timeout, the wait of an accepted abort
  (what is left of the timeout), and the delivery of observers and subscribers. Absent, the flow uses
  the global functions, looked up at each call, so fake timers installed after `applyFlow` still apply.
  A simulation passes its own to control time without faking globals.

### A flow starts from given states, an option

- `applyFlow`'s config takes `start`, an object that gives an instance under a state's name, taken as that
  state's committed one in place of the initial variant built from the target's props, for tests and tools
  that begin in the middle of a session. Nothing runs for it: no handler, no log entry, no enter, so the
  instance may be in an asynchronous variant; events and watches compare the first commit with it. A
  variant marked transitional is refused as in an initial instance, and the result-name check runs on it
  too. Nothing else is checked: a name that matches no state is ignored and an instance of another
  definition is taken as it is.

### Taps: told each dispatch, each handler outcome and each step's end

- `addFlowTap(tap)` adds a `FlowTap` that every flow of the page tells, and returns the function that
  removes it. `dispatched(target, signal)` is told of each dispatch before its reducers run, a muted or
  ignored one included; `handled(target, kind, call, result)` of each exit, update, enter and transition
  handler's result, inside the step before it commits (a transition's when its work settles, a late answer
  after the end committed). A commit handler is not told. A tap only observes: a dispatch to the target
  from inside it, and `disposeFlow`, throw as in a handler, and its throw goes to `console.error` without
  stopping the step or the other taps. It is meant for tools that record a session, not for application
  code.
- `FlowTap.ended(target, step)` is told once for every log entry a dispatch writes, a muted one's too,
  once the step and its commit handlers ran: inside the dispatch, but for a transition's end and an
  accepted abort's step, when the work settles or the wait ends. `FlowTapStep` gives the
  dispatch's signal, whether it was sent as an abort, the step's result, the entry's transition mark, the
  changes it committed node by node with their instances, the observers that fired, and the calls of the
  works a timeout, another work's refusal or an accepted abort left unsettled. Every `dispatched` whose
  dispatch returns is followed by exactly one `ended` with the same signal object, and a declared
  transition's end adds one more.

### The final result as data on a log entry

- `StateFlowLogEntry.finalResultData` gives the final result beside the text `finalResult`, so a reader
  need not parse the text: `kind` (the `ResultKind`'s name), `message` (an Ignored or Rejected result's,
  else `null`) and `errors` (`{ name, message }` for each error of an Error result, as strings; two
  Errors the engine merged are listed flat, in merge order, and any other error, a handler's
  AggregateError included, is one item; none for another kind). The text and `message` of the entry are as
  before. A muted dispatch writes no entry, so no data, and an entry has none when reading an error's name
  or message threw while it was built.

### A list of what a flow is made of

- `listStates(states)` lists, as plain data, the definitions it is given in their order: each one's name
  and signals, and per variant, in the order of the definition's keys, its name, its marks (`initial`,
  `transitional`, `async`), the signals it has a reducer for and the named results it declares. A nested
  definition is
  listed only when the caller names it. `listHandlers(target)` lists the handlers registered on a target
  as `{ variant, kind, name }`, whatever mocks and the handlers-off switch say, and throws for a target
  with no flow. Neither lists transitions, which exist only as what a reducer returns, and neither adds
  anything to a dispatch.
- `definitionOf(items)` gives the definition whose instances an Items holds, an empty one's too, so a tool
  that writes an Items as data can name it and build it again.
- `isVariant(value)` tells a state variant from any other value, so a tool that writes a prop holding a variant
  as data can name it.

### Error codes, with the fix beside each error

- Every error the engine raises carries a stable `code` (`SF001` to `SF093`, one per distinct message, never
  reused or renumbered; `SF077` is unused), and its message is the text it had before, then ` [<code>] <fix>`: the
  code and a short fix. The table lives in the repository at `packages/core/src/error-codes.json` and gives each
  code's message, cause and fix; the package does not export it. A refusal whose text the engine writes keeps its
  text, and its result names the code: `Result.code`, also an Error result's code when its error is the engine's,
  and `null` for every other result; a merge that joins two messages names the first code of the two. An error's
  code always names its own text: an error that wraps another ends with its own code and fix, and the error it
  wraps, when there is one, is its `cause`. `finalResultData` gains `code`. A Result keeps its code in one private
  field, `null` on success: one stored `null` per Result, and no other work. Breaking: the constructors are
  `new StateFlowError(code, message, inner?)` and `new TransitionAborted(kind, code, message)`.

### An agent guide in the package, and doc examples checked in CI

- The package ships `agent-guide.md` beside `dist`, written for coding agents and for the version it ships
  with: how to test code built on StateFlow with handlers off, what a reducer and a handler may do, how to
  send and read a result, and every error code with its message, cause and fix, generated from
  `error-codes.json` and checked against it by a test. The README names it. The declaration files in `dist`
  keep their doc comments, which the guide sends an agent to.
- Every TypeScript block of the README and the docs site compiles against the engine's source in the test
  suite, a page's fragments together as one module under the installation page's compiler options, and runs:
  its tests run, and an outcome a comment states after a statement (`String(media); // "media.playing"`) is
  asserted. Every page runs, the names it uses but does not define given small stand-ins. An API signature in
  shorthand is marked `{% shorthand=true %}`, and each of its statements must declare an engine export by name,
  with members of that export. A block the check leaves out is marked `{% unchecked="<reason>" %}`
  in its page, and it and every block in another language is counted as a skipped test.
- The examples name every handler they register, and the session example closes a producer and a socket in
  a commit delegate of its exit handlers instead of at once, since an exit runs in a refused step too. Their
  log lines name those handlers where they were empty before.

### Equal answers by value, an option

- `applyFlow`'s config takes `equalAnswers`. `"identity"`, the default, keeps the rule that only the
  instance a reducer was given changes nothing. With `"value"`, a next of that instance's variant whose
  props equal its props counts as that instance too: no handler runs and nothing commits there, and
  observers, subscribers and the log see no change. Props compare by `===`, a `Box` by `equals`, a
  `FrozenSet` by size and elements, a `FrozenMap` by size, keys and equal values, and arrays and plain
  records element by element at any depth; a nested state, an `Items` and any other object only by
  `===`. A temp and a failed compare by identity in either mode, so a failed with equal props still
  takes `FAILURE`. The cost is one walk of the props for each answer whose next is another instance of
  its node's variant.

### Observation of nested states

- `observe()` takes a nested state's variant too, which replaces the rule that it takes only variants
  of the target's top-level states. Every node of that state that a commit changes into the variant
  tells the observer (each element of an `Items` that changed, say); the callback gets the committed
  instance and, as a second argument (a spy asserted with `toHaveBeenCalledWith` now sees it), the
  node's path as the log names it (`media`, `media.producers[cam]`). The compare gets the node's
  instances before and after; a nested node that held no instance of its state before, at a position
  that was empty or held another state, has none, and its callback runs without the compare. A node
  that a commit removes tells no observer. An observer's result in the log entry is named by the node's
  path. An observer of a variant is told of every node of its state, so an existing observer of a
  top-level state whose definition is also held nested now gets those nodes too, told apart by the path.
- The target's type must have a prop under each variant's state name, of that state's props, or hold
  that state's instances below its top-level props, in a prop or an `Items`, at any depth, so a variant
  of a state outside the target still does not compile. The types find a nested state by its name alone,
  in anything the target's props hold: a variant of a state that only an object outside the flow holds,
  or of another definition with a nested state's name, compiles too, and its observer never fires. The
  types cannot search the polymorphic `this` of a class, or a target typed by a type parameter, for
  nested states: a nested state's variant does not compile with those, and `this as Player` passes the
  target typed as the class.
- `observe()` no longer throws for a variant that is not a top-level state's: at run time a nested state
  that no node holds yet cannot be told from a state outside the flow, so a call the types let through,
  as a target or a variant typed `any` does, registers an observer that may never fire.
- `subscribeFlow` also delivers a `FlowChange` per nested node that changed, in pre-order after its
  top-level state's change, which stays as it was. `FlowChange.path` is a nested node's path, absent on a
  top-level state's change; `stateName` names the state of the node's instance, after the change or, when
  the node left, before it. A side where a nested position is empty is `undefined`, its variant
  `"(none)"`.
- An observer is told only of its own variant's nodes, also when two definitions share a name.

### Named results reach every state

- A named result is a fact of the flow. When a handler returns one, its node folds it as before; then, in the same
  step, every node of every other state whose variant has a result reducer of that name, top-level or nested, runs it
  on the snapshot the step started from, as a signal's reducers run on the snapshot before the signal: the reducer
  gets the node as it stood there, and its ctx reads that snapshot. The other nodes of the declaring state do not take
  it. Before, only the declaring variant's reducer folded a result, and another state learned it from a follow-up
  signal.
- Such a reducer answers as a signal reducer does: props, an instance of its own state of any variant, or a
  `StateResult`. An Ignored answers nothing; a Rejected, an Error or a throw refuses the step as a handler's refusal
  does; a transition or a failed is an Error. The answers commit with the step, which runs the handlers of the nodes
  they change, and its log entry lists every change. A transition handler's result folds before the end step, so the
  end step runs those handlers with its own. An enter handler's result folds after the enter phase, so a further round
  of the same step runs them, exits, then updates, then enters, on the target with the results folded in; the named
  results that round returns are taken in turn, and the step commits once nothing more takes one.
- The rules of a signal's answers hold for them: a child's answer lands in its parent's, an answer that replaces or
  removes a node whose own reducer answered too is an Error, and so is one that leaves a transitional variant or
  enters an asynchronous one. A node the step, or an earlier result's answer, changed cannot answer: two answers would
  decide one state. In a transition's temp step, a node at or below the declaring node answers only when the
  transition's next and failed both keep it, so the end keeps the answer.
- `defineFlow` takes, among a variant's result reducers, one under any name the variant does not declare:
  `(state, data, ctx) => props | instance | StateResult`, with `data` typed `never`, so the reducer writes out the type
  the declaring state's parser returns. A name the variant declares still needs its reducer, but a misspelled name of
  another state's result compiles, as a reducer of a result no state declares. A variant with neither signals nor
  named results defines FAILURE's reducer, with any other state's beside it. A reducer under a name its own variant
  declares folds only that variant's result, so a clash that `applyFlow` does not see reaches no such reducer.
- `applyFlow` throws when two definitions declare named results of one name, among its states and the nested states
  and `Items` their initial instances hold, at any depth; one definition may declare a name on several variants. A
  definition that a node first holds later, in a position that held none, is not checked.
- `FAILURE` is no named result: only the nodes the step into failed itself enters or updates take it.

### Update handlers return named results

- An update handler may return a named result of the variant it updates, which replaces the rule that only an enter or
  a transition handler may return one. It folds into the new instance after the enter phase, in the same fold as the
  enter handlers' results and before them: the update handlers saw the instance as the reducer declared it, and the
  commit, the observers and the log entry see it folded. Every other state with a result reducer of that name takes it
  in the same step, as it takes an enter handler's. A named result from an exit handler, or of another variant, stays
  an Error.
- `UpdateHandler<V>`, exported, types an update handler and an update mock: a plain result or a named result of `V`.
  `StateHandler<V>` types exit handlers only.

### Enter and update handlers get the step's AbortSignal

- An enter or update handler gets the step's `AbortSignal` as a fifth argument, after `key`:
  `(state, snapshot, prev, key, signal) => HandlerResult`, a mock's included. Every enter and update handler of the
  step gets the same signal, a further round's too. It aborts when the step does not commit, whatever stopped it: a
  handler refused or threw, a named result did not fold, another state's answer to it failed, the named results broke
  a `DisposableBox` rule, or a throw stopped the step before its commit. The engine still undoes nothing, so on the
  abort the handler releases what it made in that call, such as a handle it returned in a named result that never
  reached a state. Once the step commits, the signal never aborts, also in a step into failed, which commits whatever
  its handlers return. It aborts inside the dispatch, as the step ends and before the failed step runs, so a listener
  that dispatches to or disposes its own target synchronously throws, as a handler does.
- Exit handlers get no signal: they release, and make nothing. A transition handler's signal stays its transition's;
  the transition's end step gives its enter and update handlers a step signal of their own.
- `EnterHandler<V>` and `UpdateHandler<V>` take the fifth parameter; `StateHandler<V>` keeps four.

### Events, watches and sibling reads

- `StateManager.defineEvent(name, changed, payload?)`: a public event of the flow. After every commit `changed(cur,
  prev)` runs on the committed states and on the states as of the commit before; true emits `name` through the
  target's own `emit` on a later timer turn, with `payload(cur)` when given. The entry records each decision under
  `observers` as `event:<name>`. `applyFlow` throws for a target without `emit`.
- `watch(target, changed, callback)`: the same test with a callback, attached and released at any time, recorded
  as `watch:<callback name>`.
- An observer's and a watch's callback runs only while the observer or the watch is registered, as a `subscribeFlow`
  subscriber's change already did: once its disposer or `disposeFlow` removed it, a callback that an earlier commit
  set does not run. Before, it ran a timer turn after that commit whatever happened meanwhile. An event due before
  `disposeFlow` still fires, and a subscriber's change due before it still arrives.
- `ctx.read(name)`: a reducer reads a top-level state of the flow by name, typed by the definitions its state
  declares with `defineState<Props, Defs>()`; a name the flow has no state of is the reducer's Error.
  `isIn(instance, ...variants)` checks a variant by name.
- Once `disposeFlow` ran, every send answers `Rejected` `<name> is disposed`, with no log entry and nothing
  dispatched, whatever its lock: one taken before, one whose wait for its turn or for a pending transition the dispose
  ended, or one asked for afterwards, which `lock()` resolves at once to a sender that holds no lock. `done()` resolves
  to that result, and `expect(ResultKind.OK)` throws, as for any kind it does not list. So no sender needs a catch,
  while a method that expects OK still throws. The release of a lock taken before still flushes the entries its label
  buffered until then.
- `FailureData`, the payload type of a `[FAILURE]` reducer, is exported.

### settled, commit delegates and DisposableBox

- `settled(target)`: resolves once every delivery set on the flow's timers ran (observers, events, watches,
  subscribers), with the deliveries their commits set, once the locks they asked for were served, and once no
  declared transition is pending. On a disposed flow it waits for the deliveries set before `disposeFlow` and takes
  no lock; it rejects when `disposeFlow` runs while it waits for the lock, behind its holder or for the transition
  that lock waits for (before, the second case resolved).
- Commit delegates, `HandlerResult#onCommit(...fns)`: functions a handler's result carries, whatever its kind, run
  right after its step commits, before the commit handlers, in the order of the calls; a step that does not commit
  drops them. A transition handler's run when the transition's end step commits, before the end step's own. A throw
  is logged as a commit result.
- `DisposableBox.of(value, opts?)`: a `Box` of a value with `Symbol.dispose` or `Symbol.asyncDispose`, which the
  engine disposes. After every step it disposes each box the step carried, in the instances it replaced or planned
  or in its handlers' named results, that the committed states no longer hold; a refused step's boxes go with those
  of the step into failed after it, once that step committed, so a box that next and failed both hold stays. A
  declared transition that does not reach its next disposes the boxes of that next and of its work's results; and
  `disposeFlow` disposes those of the final states. It calls `Symbol.dispose`, or else `Symbol.asyncDispose` without
  awaiting it, once per value.
- Before any handler runs, a dispatch is an Error when the states it may commit hold one `DisposableBox` in two
  places or one the engine disposed already, or when a declared transition's temp drops a box that the committed
  states hold and its next or failed holds again. A step other than a step into failed is refused the same way,
  before its commit, when its named results, as they fold in and other states take them, leave one box in two places
  or place a disposed one; a transition's end is checked so even with nothing to fold, since the temp step's fold may
  have dropped a box next holds again. Until the first `DisposableBox.of`, the engine skips these checks and the
  disposal scans.

### The step into failed calls the handlers of its diff

- A failed may hold the instances its refused step entered or updated. The step into failed calls the handlers of
  its diff from the instances before the signal, as any step does, so it enters or updates such an instance again:
  an enter or update handler may run twice in one dispatch, as an exit handler may, the refused call's `AbortSignal`
  aborting before the second call.

### Union payloads

- `defineSignal` with a union payload gives one factory that takes any member, where a union gave a union of
  factories no argument could call. `HandlerMocks.transition` takes a union of asynchronous variants as one handler.
- A payload type that unites an object with `void` (`{ reason: string } | void`) makes a signal without a payload.

## [1.2.0] - 2026-07-07

### Added

- `Box` / `isBox` — an opaque, owned handle for live resources (MediaStream, sockets, DOM
  elements) that must live in state without being deep-frozen. `Box.deref()` returns the
  wrapped reference in effect/observer scope and **throws inside a reducer**; `equals`
  compares by identity; the wrapper serializes as `Box(<name>#<id>)`.
- `FrozenSet` / `FrozenMap` — immutable, throw-on-mutate collections usable directly in state
  props (e.g. `capacities: FrozenSet<string>`).
- **Flat-state enforcement** — every constructed state now deep-freezes its plain-data props
  (nested objects/arrays included), not just the top-level container. `Box`es are skipped
  (their interior stays live); a raw live class instance in a prop is dev-warned.
- **Reducer-access rule** — dispatching from inside a reducer now throws a `StateFlowError`
  (reducers are pure — no side effects, no dispatch).

### Fixed

- `Infer` / `ExtractName` — corrected an over-narrow type constraint that made
  `Infer<typeof builtState>` resolve to `never` (and broke multi-state `applyFlow` with
  strongly-typed targets). Both now wildcard-infer, so `Infer` recovers the real props from a
  built `StateDefinition`/`StateVariant` and `ExtractName` recovers the real state name. The
  `SignalDefinition` branch (`Infer<typeof someSignal>`) is unchanged.

## [1.1.0] - 2026-07-01

### Added

- `subscribeFlow(target, subscriber)` — observation-only per-flow subscription
  delivering `FlowChange` (with real prev/next state instances) once per changed
  state, post-commit and isolated. Exposes `FlowChange` and `FlowSubscriber` types.

## [1.0.1] - 2026-06-16

### Fixed

- Export the `StateDefinition` and `StateInstance` types from the public entry
  point. They were already part of the public surface by inference —
  `defineState().build()` returns a `StateDefinition`, and the exported
  `StateResult` / `StateVariant` reference `StateInstance` — but were not
  nameable, so consumers re-exporting those results in their own `.d.ts` hit
  TypeScript's TS2883 portability error. Exposing them by name repairs the
  declaration surface. No runtime or behavioral change.

## [1.0.0] - 2026-06-13

### Added

- Initial public release of **StateFlow** — type-safe, immutable state
  management built on signals, flows, and frozen state snapshots.
- Public API: `defineSignal`, `defineState`, `defineFlow`, `applyFlow`,
  `lock` / `send`, `observe`, `dispatch` (deprecated escape hatch), `sync`,
  `disposeFlow`, and `StateManager`.
- `Result` / `ResultKind` / `ResultCollector` for explicit, type-safe
  transition outcomes (`ok` / `ignore` / `reject` / `error` / `transition` /
  `enqueue`).
- Logging utilities: `addGlobalLogHandler`, `consoleLogHandler`,
  `setConsoleLogSilenced`, `setGlobalDispatchContextProvider`, and the
  `StateFlowLogEntry` / `StateFlowLogHandler` types.
- Helpers and types: `Infer`, `StateFlowError`, `serializeDebug`, `isState`,
  `stateVar`, and the public symbols `PARSER`, `SIGNALS`, `STRING_REPR`,
  `VARIANT`.

[Unreleased]: https://github.com/ilya-pirogov/stateflow/compare/v2.1.0...HEAD
[2.1.0]: https://github.com/ilya-pirogov/stateflow/compare/v2.0.2...v2.1.0
[2.0.2]: https://github.com/ilya-pirogov/stateflow/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/ilya-pirogov/stateflow/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/ilya-pirogov/stateflow/compare/v1.2.0...v2.0.0
[1.2.0]: https://github.com/ilya-pirogov/stateflow/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/ilya-pirogov/stateflow/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/ilya-pirogov/stateflow/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/ilya-pirogov/stateflow/releases/tag/v1.0.0

// A compile fixture for holds.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no other
// line may. The comment above a marked line says why it must fail.
import { defineState, type InstanceOf, type Items, ok } from "../..";

// A meter reads its parent's volume, so it declares that view of its parent; a handler's builder reads it typed, or
// undefined where the meter has no parent.
export const meter = defineState<{ level: number }, any, { readonly volume: number }>()
  .name("meter")
  .variant("on", { initial: true })
  .variant("live", {
    handlers: {
      show: { on: "enter", args: (_m, ctx) => ({ volume: ctx.parent?.volume }), outcomes: { shown: ok() } },
    },
  })
  .build();

// The view has no gain, so a builder cannot read one.
defineState<{ level: number }, any, { readonly volume: number }>()
  .name("dial")
  .variant("on", {
    initial: true,
    handlers: {
      show: { on: "enter", args: (_m, ctx) => ({ gain: ctx.parent?.gain }), outcomes: { shown: ok() } }, // EXPECT ERROR
    },
  });

// A state that declares no view of its parent.
export const lamp = defineState<{ on: boolean }>().name("lamp").variant("on", { initial: true }).build();

// A mixer's props have the volume the meter reads.
export const mixer = defineState<{ volume: number; meter: InstanceOf<typeof meter> | null }>()
  .name("mixer")
  .holds({ meter })
  .variant("on", { initial: true })
  .build();

// A state that declares no view of its parent may be held by any state.
export const desk = defineState<{ lamp: InstanceOf<typeof lamp> | null }>()
  .name("desk")
  .holds({ lamp })
  .variant("on", { initial: true })
  .build();

// An amp's props have no volume, the part of its parent the meter reads.
defineState<{ gain: number }>().name("amp").holds({ meter }); // EXPECT ERROR

// A volume of another type does not fit the view either.
defineState<{ volume: string }>().name("radio").holds({ meter }); // EXPECT ERROR

// An optional prop and an Items of the held state may both be declared for it.
export const shelf = defineState<{ lamp?: InstanceOf<typeof lamp>; lamps: Items<typeof lamp, string> }>()
  .name("shelf")
  .holds({ lamp, lamps: lamp })
  .variant("on", { initial: true })
  .build();

// The props have no lamp.
defineState<{ light: InstanceOf<typeof lamp> | null }>().name("porch").holds({ lamp }); // EXPECT ERROR

// The lamp prop holds data.
defineState<{ lamp: string }>().name("label").holds({ lamp }); // EXPECT ERROR

// The lamp prop holds a meter.
defineState<{ volume: number; lamp: InstanceOf<typeof meter> | null }>().name("socket").holds({ lamp }); // EXPECT ERROR

// The lamps prop holds meters.
defineState<{ volume: number; lamps: Items<typeof meter, string> }>().name("rack").holds({ lamps: lamp }); // EXPECT ERROR

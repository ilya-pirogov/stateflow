// A compile fixture for holds.spec.ts, never run: every line marked EXPECT ERROR must fail to compile, and no other
// line may. The comment above a marked line says why it must fail.
import { defineState, type InstanceOf, type Items, type StateDefinition } from "../..";

export const meter = defineState<{ level: number }>().name("meter").variant("on", { initial: true }).build();

export const lamp = defineState<{ on: boolean }>().name("lamp").variant("on", { initial: true }).build();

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
defineState<{ lamp: InstanceOf<typeof meter> | null }>().name("socket").holds({ lamp }); // EXPECT ERROR

// The lamps prop holds meters.
defineState<{ lamps: Items<typeof meter, string> }>().name("rack").holds({ lamps: lamp }); // EXPECT ERROR

// A folder holds folders; the type is written out, since a definition whose props name it cannot be inferred from its
// own initializer.
interface Folder {
  folders: Items<FolderDefinition, string>;
}
type FolderDefinition = StateDefinition<Folder, "open", unknown, "folder">;

// The state a function returns is checked as a named one: the folders prop does not hold lamps.
defineState<Folder>()
  .name("box")
  .holds({ folders: () => lamp }); // EXPECT ERROR

// A list of states for a prop typed as an instance of one of them or null, named or returned by a function.
type Light = InstanceOf<typeof lamp> | InstanceOf<typeof meter> | null;
export const desk = defineState<{ light: Light }>()
  .name("desk")
  .holds({ light: [lamp, meter] })
  .variant("on", { initial: true })
  .build();
defineState<{ light: Light }>()
  .name("bench")
  .holds({ light: () => [lamp, meter] });

// The light prop may hold a meter, which the list leaves out.
defineState<{ light: Light }>()
  .name("lantern")
  .holds({ light: [lamp] }); // EXPECT ERROR

// A list holds no Items.
defineState<{ lamps: Items<typeof lamp, string> }>()
  .name("rack")
  .holds({ lamps: [lamp] }); // EXPECT ERROR

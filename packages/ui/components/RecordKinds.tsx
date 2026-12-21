// SPDX-License-Identifier: LGPL-3.0-only
import {
  createContext,
  createMemo,
  createUniqueId,
  type Element,
  For,
  useContext,
} from "solid-js";
import { foldRecords, passiveRecord } from "@otk/client";
import type { Activity, DisclosureCategory, Preferences } from "@otk/protocol";
import { transcriptDisclosureIdentity } from "../features/transcript-context.tsx";
import { focusControl } from "../keyboard/focus.ts";
import { MetaItem, MetaRow } from "./ChromeMeta.tsx";
import {
  BoundDisclosure,
  DisclosureFocusHome,
  useDisclosureOwner,
} from "./Disclosure.tsx";

const RecordKindsRegion = createContext<{ id: string; label: string } | null>(
  null,
);
export const useRecordKindsRegion = () => useContext(RecordKindsRegion);

/** Both interval and work frames borrow this category disclosure owner. */
export default function RecordKinds<T>(props: {
  items: readonly T[];
  activity(item: T): Activity | undefined;
  /** Nested records contribute their own member collection, not a second total. */
  members?(item: T): readonly unknown[];
  prefs: Preferences;
  identity: string;
  label: string;
  render(
    visible: () => T[],
    meta: (include?: (category: DisclosureCategory) => boolean) => Element,
    focusHome: (item: T) => (() => void) | undefined,
  ): Element;
}): Element {
  const id = createUniqueId();
  const identify = transcriptDisclosureIdentity();
  const owner = useDisclosureOwner();
  const parentHome = useContext(DisclosureFocusHome);
  const triggers = new Map<DisclosureCategory, HTMLButtonElement>();
  const identity = (category: DisclosureCategory) =>
    identify({ owner: props.identity, category });
  const input = (category: DisclosureCategory) => ({
    category,
    prefs: () => props.prefs,
  });
  const binding = (category: DisclosureCategory) =>
    owner().bind("recordKinds", identity(category), input(category));
  const focusHome = (item: T) => {
    const activity = props.activity(item);
    if (!passiveRecord(activity)) return;
    const category = activity.category;
    return () => {
      if (!focusControl(triggers.get(category), { preventScroll: true })) {
        parentHome?.();
      }
    };
  };
  const folded = createMemo(() =>
    foldRecords(
      props.items,
      props.activity,
      (category) => binding(category).open(),
      (item) => props.members?.(item).length ?? 1,
    )
  );
  const meta = (include?: (category: DisclosureCategory) => boolean) => (
    <MetaRow whole={!!folded().folds.length}>
      <For
        each={include
          ? folded().folds.filter(({ category }) =>
            include(category)
          )
          : folded().folds}
        keyed={(fold) => fold.category}
      >
        {(fold) => (
          <MetaItem rank={0} required>
            <BoundDisclosure
              tooltip="Record group - show or hide these records."
              kind="recordKinds"
              binding={binding(fold().category)}
              variant="meta"
              label={fold().label}
              hasContent={() => true}
              controls={id}
              recordKind={fold().category}
              triggerRef={(element) => triggers.set(fold().category, element)}
            />
          </MetaItem>
        )}
      </For>
    </MetaRow>
  );
  return (
    <RecordKindsRegion value={{ id, label: props.label }}>
      {props.render(() => folded().visible, meta, focusHome)}
    </RecordKindsRegion>
  );
}

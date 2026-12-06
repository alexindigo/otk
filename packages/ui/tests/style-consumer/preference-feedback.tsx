// SPDX-License-Identifier: LGPL-3.0-only
import ThemePicker from "../../components/ThemePicker.tsx";
import KeysHelp from "../../components/KeysHelp.tsx";
import { makeKeymap } from "../../keyboard/keys.ts";
import { createPreferenceChoices } from "@otk/client";
import { solidState } from "../../state/binding.ts";

export default function PreferenceFeedback() {
  let held: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const save = () => {
    held = Promise.withResolvers<void>();
    return held.promise;
  };
  styleTest.settlePreference = () =>
    held?.reject(new Error("private SQL /secret/path"));
  const choices = createPreferenceChoices({
    factory: solidState,
    persist: save,
  });
  const keys = makeKeymap({
    describe: () => "Probe action",
    request: () => true,
  });
  keys.bind({ id: "probe", command: "probe", key: "Mod+p" });
  return (
    <>
      <section data-preference-surface="theme">
        <ThemePicker
          theme={styleTest.engine}
          ready
          systemLightTheme="otk-light"
          pending={choices.pending("theme")}
          onSave={(id) => choices.save("theme", id)}
          onSystemLightSave={(id) => choices.save("systemLightTheme", id)}
          onClose={() => {}}
        />
      </section>
      <section data-preference-surface="keys">
        <KeysHelp
          keymap={keys}
          ready
          pending={choices.pending("keymap")}
          onSave={(value) => choices.save("keymap", value)}
          onClose={() => {}}
        />
      </section>
    </>
  );
}

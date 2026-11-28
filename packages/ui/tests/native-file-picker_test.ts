// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createRoot } from "solid-js";
import { nativeFilePicker } from "../components/native-attributes.ts";

Deno.test("native file picker captures one file before clearing the browser field", () => {
  const file = new File(["image content"], "icon.svg", {
    type: "image/svg+xml",
  });
  let opened = 0;
  const field = {
    click: () => opened++,
    files: [file],
    value: file.name,
  };
  const event = { currentTarget: field } as unknown as Event & {
    currentTarget: HTMLInputElement;
  };
  const received: (File | undefined)[] = [];
  const { picker, dispose } = createRoot((dispose) => ({
    picker: nativeFilePicker((chosen) => {
      assertEquals(field.value, file.name);
      received.push(chosen);
    }),
    dispose,
  }));
  try {
    picker.ref(event.currentTarget);
    for (let pick = 0; pick < 2; pick++) {
      picker.open();
      field.value = file.name;
      picker.change(event);
      assertEquals(field.value, "");
    }
  } finally {
    dispose();
  }
  picker.open();
  assertEquals(opened, 2);
  assertEquals(received, [file, file]);
});

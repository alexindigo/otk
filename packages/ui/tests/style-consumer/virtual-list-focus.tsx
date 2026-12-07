// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, flush } from "solid-js";
import VirtualList from "../../components/VirtualList.tsx";

export default function VirtualListFocus() {
  const [keys, setKeys] = createSignal(["Alpha", "Beta", "Gamma"]);
  const regroup = () => {
    setKeys((keys) => keys.slice().reverse());
    // Reconcile in the input task, before delayed focus handlers can run.
    flush();
  };
  return (
    <VirtualList
      label="Focus retention"
      keys={keys()}
      estimate={32}
      render={(key) => (
        <>
          <button type="button" onClick={regroup}>{`Move ${key}`}</button>
          <button
            type="button"
            onClick={(event) => {
              event.currentTarget.blur();
              regroup();
            }}
          >
            {`Blur and move ${key}`}
          </button>
        </>
      )}
    />
  );
}

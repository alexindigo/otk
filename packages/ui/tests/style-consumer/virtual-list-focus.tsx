// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, flush, Show } from "solid-js";
import VirtualList from "../../components/VirtualList.tsx";

function LateTailMeasurement() {
  const keys = ["one", "two", "three", "four", "five", "six", "tail"];
  const [filled, setFilled] = createSignal(false);
  const [settledTop, setSettledTop] = createSignal<number>();
  let viewport!: HTMLDivElement;
  return (
    <>
      <button type="button" onClick={() => setFilled(true)}>Fill tail</button>
      <div
        ref={(element) => viewport = element}
        role="region"
        aria-label="Tail viewport"
        data-settled-top={settledTop()}
        style={{
          "block-size": "96px",
          "overflow-y": "scroll",
          "overflow-anchor": "none",
        }}
      >
        <VirtualList
          label="Tail rows"
          viewport={() => viewport}
          keys={keys}
          estimate={32}
          overscan={0}
          anchorable={() => false}
          onPosition={({ scrollTop }) => setSettledTop(scrollTop)}
          render={(key) =>
            key === "tail"
              ? (
                <Show when={filled()}>
                  <div style={{ "block-size": "32px" }}>Late tail content</div>
                </Show>
              )
              : <div style={{ "block-size": "32px" }}>{key}</div>}
        />
        {/* Following flow lets the empty tail reach the viewport's top edge. */}
        <div aria-hidden="true" style={{ "block-size": "96px" }} />
      </div>
    </>
  );
}

export default function VirtualListFocus() {
  if (new URLSearchParams(location.search).has("late-tail")) {
    return <LateTailMeasurement />;
  }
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

// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import FormDock from "../components/FormDock.tsx";
import CollapsedTakeover from "../components/CollapsedTakeover.tsx";
import { useSessionPorts } from "../registries/session.tsx";
import type {
  GlobalSurfaceDefinition,
  SurfaceRegistry,
  TakeoverDefinition,
} from "../registries/shell.ts";
import { useShellPorts } from "../shell/context.tsx";
import { bindFormDock } from "./request-dock-bindings.ts";

export function registerGlobalForms(
  registry: SurfaceRegistry<GlobalSurfaceDefinition>,
): void {
  registry.register({
    id: "forms",
    capability: "forms",
    component: () => {
      const shell = useShellPorts();
      return (
        <div class="otk-global-forms">
          <For each={shell.servers()} keyed={(server) => server.id}>
            {(server) => (
              <>
                <For
                  each={shell.forms?.(server().id).filter((f) =>
                    f.owner.kind === "location" &&
                    shell.connection(server().id).attention.get("form", f.id)
                      ?.dismissed
                  ) ?? []}
                  keyed={(f) => f.id}
                >
                  {(request) => (
                    <CollapsedTakeover
                      request={request()}
                      entities={shell.inbox(server().id).entities}
                      onShow={() =>
                        shell.connection(server().id).attention.show(
                          "form",
                          request().id,
                        )}
                    />
                  )}
                </For>
                <For
                  each={shell.forms?.(server().id).filter((f) =>
                    f.owner.kind === "location" &&
                    !shell.connection(server().id).attention.get("form", f.id)
                      ?.dismissed
                  ).slice(0, 1) ?? []}
                  keyed={(f) => f.id}
                >
                  {(request) => {
                    const inputs = bindFormDock(
                      request,
                      shell.connection(server().id).attention,
                    );
                    return (
                      <FormDock
                        {...inputs}
                        entities={shell.inbox(server().id).entities}
                        connected={shell.formReady?.(server().id, request())}
                        request={request()}
                        onDismiss={() =>
                          shell.connection(server().id).attention.dismiss(
                            "form",
                            request().id,
                          )}
                        failureTarget={{
                          sidecarId: server().id,
                          ...(request().owner.kind === "location"
                            ? {
                              directory:
                                (request().owner as { directory: string })
                                  .directory,
                            }
                            : {}),
                        }}
                        onReply={(answer) => {
                          const { attention, rpc } = shell.connection(
                            server().id,
                          );
                          return attention.dispatch(
                            { kind: "form", requestID: request().id, answer },
                            rpc,
                            {
                              presentation: "feature-owned",
                              intent: rpc.intent(),
                            },
                          );
                        }}
                        onCancel={(message) => {
                          const { attention, rpc } = shell.connection(
                            server().id,
                          );
                          return attention.dispatch(
                            { kind: "form", requestID: request().id, message },
                            rpc,
                            {
                              presentation: "feature-owned",
                              intent: rpc.intent(),
                            },
                          );
                        }}
                      />
                    );
                  }}
                </For>
              </>
            )}
          </For>
        </div>
      );
    },
  });
}
export function registerFormTakeover(
  registry: SurfaceRegistry<TakeoverDefinition>,
): void {
  registry.register({
    id: "forms",
    capability: "forms",
    active: (session) => !!session.forms?.().length,
    component: (props) => {
      const session = useSessionPorts();
      return (
        <For
          each={session.forms?.().slice(0, 1) ?? []}
          keyed={(r) => r.id}
        >
          {(request) => {
            const inputs = bindFormDock(request, session.requests, session);
            const ownerSessionID = () => {
              const owner = request().owner;
              return owner.kind === "session" ? owner.sessionID : undefined;
            };
            const target = () => {
              const id = ownerSessionID() ?? session.sessionID();
              const entry = session.entry(id);
              return {
                ...session.failureTarget?.(),
                sessionID: id,
                directory: entry?.directory,
                label: entry?.title,
              };
            };
            return (
              <FormDock
                {...inputs}
                notice={props?.notice}
                focusNotice={props?.focusNotice}
                opened={props?.opened}
                entities={session.entities?.()}
                request={request()}
                childTitle={(() => {
                  const id = ownerSessionID();
                  return id && id !== session.sessionID()
                    ? session.entry(id)?.title || id
                    : undefined;
                })()}
                onDismiss={session.requests && (() => {
                  session.requests!.dismiss("form", request().id);
                })}
                failureTarget={target()}
                onDirty={(value, text) => session.dirty("forms", value, text)}
                onReply={(answer) =>
                  session.replyForm?.({ requestID: request().id, answer }) ??
                    session.requests!.dispatch(
                      { kind: "form", requestID: request().id, answer },
                      { call: session.rpc },
                      {
                        facts: { target: target() },
                        presentation: "feature-owned",
                      },
                    )}
                onCancel={(message) =>
                  session.replyForm?.({ requestID: request().id, message }) ??
                    session.requests!.dispatch(
                      { kind: "form", requestID: request().id, message },
                      { call: session.rpc },
                      {
                        facts: { target: target() },
                        presentation: "feature-owned",
                      },
                    )}
              />
            );
          }}
        </For>
      );
    },
  });
}

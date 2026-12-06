// SPDX-License-Identifier: LGPL-3.0-only
import { sourceInventory } from "./analysis.ts";
import { component, derivations, tail } from "./state-lint-derivation.ts";
import { disclosures } from "./state-lint-disclosure.ts";
import { sharedSearchProof } from "./state-lint-search.ts";
import { inFlowNotices } from "./state-lint-notices.ts";
import { collectionSummaries } from "./state-lint-collection.ts";
import { editorPlaceholders } from "./state-lint-placeholder.ts";
import { visuals } from "./state-lint-visuals.ts";
import { catalogAdmission } from "./state-lint-catalog.ts";
import { taskNavigationContract } from "./state-lint-task-navigation.ts";
import { sessionOwnerVerdicts } from "./state-lint-owner-verdict.ts";
import { statusCopy } from "./state-lint-status-copy.ts";
import { releaseOutcomes } from "./state-lint-action-outcome.ts";
import { horizontalSelectionPaint } from "./state-lint-selection.ts";
import { composerFocusBypasses } from "./state-lint-focus.ts";
import { rawInstanceLabel } from "./state-lint-instance-label.ts";
import {
  helpAdmission,
  interactionRow,
} from "./state-lint-composer-controls.ts";
import {
  layoutEffect,
  listener,
  nativePopoverClose,
  nodeReceiver,
  rawEvidence,
  schedulerEffect,
} from "./state-lint-effects.ts";
import { call, jsxKey, member, ViewSource } from "./state-lint-source.ts";
import { nodes, type t } from "./syntax.ts";

export type Mode = "report" | "fail";
export const mode: Mode = "report";
const rules = {
  S1: "no-view-domain-state",
  S2: "no-raw-view-evidence",
  S3: "no-handler-ui-mutation",
  S4: "no-side-derivation",
  S5: "no-view-layout-behaviour",
  S6: "no-view-scheduler",
  S7: "no-imperative-notice",
  S8: "no-operation-error-sink",
  S9: "no-hand-rolled-disclosure",
  S10: "no-unreserved-flow-notice",
  S11: "no-editable-placeholder-content",
  S12: "no-split-collection-summary",
  S13: "no-unbound-visual",
  S14: "stable-interaction-row-slots",
  S15: "owned-help-admission",
  S16: "resource-admission-needs-value",
  S17: "task-navigation-binds-membership",
  S18: "one-captured-task-intent",
  S19: "bind-owner-verdict",
  S20: "status-copy-has-subject",
  S21: "no-silent-action-refusal",
  S22: "shared-horizontal-selection-paint",
  S23: "composer-focus-owned-by-composer",
  S24: "no-instance-id-label",
} as const;
type Rule = keyof typeof rules;
export type Diagnostic = {
  path: string;
  line: number;
  column: number;
  rule: Rule;
  message: string;
  operation: string;
  owner: string;
};

const uiRoots = ["packages/ui/", "web/src/"];
const ownerRoots = ["packages/client/", "packages/protocol/", "core/"];
const productionSource = (path: string) =>
  /\.[cm]?[jt]sx?$/.test(path) &&
  !/\/(?:tests|node_modules|dist|vendor|generated|\.test-state|tmp)\//.test(
    path,
  ) &&
  !/(?:[._-](?:test|spec|generated)|\.d)\.[cm]?[jt]sx?$/.test(path);
export const isViewSource = (path: string) =>
  uiRoots.some((root) => path.startsWith(root)) && productionSource(path);
const isProjectionSource = (path: string) =>
  ownerRoots.some((root) => path.startsWith(root)) && productionSource(path);
export const viewSources = (root?: URL) =>
  sourceInventory({
    root,
    directories: uiRoots,
    include: (path) => isViewSource(path) || path.endsWith(".css"),
  });
export const lintSources = (root?: URL) =>
  sourceInventory({
    root,
    directories: [...uiRoots, ...ownerRoots],
    include: (path) =>
      isViewSource(path) || isProjectionSource(path) ||
      path.endsWith(".css"),
  });

const protectedFact =
  /^(?:active(?:Project|Session|Task)|(?:selected(?:Project|Session|Task|Model|Agent)|selection)|(?:project|session|task)(?:Status|State|Rows|Count|Order)|projectSettings|unseenCount|draft(?:s|Text|Recovery|Recoveries)?|attachments|queued(?:Send|Input|Prompt)|(?:send|request|answer|submission|delivery)(?:State|Status|Pending|Error|Outcome|Ready)|work(?:Runs|Segments|State|Status|Selection|Timing)|(?:preferences?|disclosure))$/i;
const protectedType =
  /^(?:EntityState|EntityStateStore|ProjectStatus|SessionSelection|ProjectSelection|ProjectEditSnapshot|BrowserDraft|DraftState|RequestState|DeliveryState|ComposerAction|LayoutPrefs|DisclosureIntent)$/;
const noticeType =
  /^(?:Feedback|FeedbackFailure|Notification|NoticeState|NotificationState|ComposerFeedback)$/;
const noticeName =
  /^(?:ComposerNotice|FeedbackStatus|NotificationCenter|SessionError|Toast|Toasts)$/;
const noticeBinding = /(?:notice|toast|banner|feedback)$/i;
const event = /^(?:on[A-Z]|on:)/;
const writesDOM =
  /^(?:hidden|disabled|innerHTML|outerHTML|innerText|textContent|className|aria\w+|inert|checked|value|open|display)$/;
const mutatesDOM =
  /^(?:setAttribute|removeAttribute|toggleAttribute|appendChild|removeChild|insertBefore|replaceChild|replaceChildren|insertAdjacentHTML|prepend|append|remove|showModal|showPopover|hidePopover|close|click)$/;
const storeMutators =
  /^(?:push|pop|shift|unshift|splice|sort|reverse|set|add|delete|clear)$/;

function ownsType(s: ViewSource, n: t.Node, names: RegExp): boolean {
  const type = s.typeOf(n);
  return !!type && [...nodes(type)].some((part) => {
    if (part.type !== "TSTypeReference") return false;
    const origin = s.importOrigin(part.typeName);
    return !!origin && /^@otk\/(?:client|protocol)$/.test(origin.module) &&
      names.test(origin.name);
  });
}

function readsDomain(s: ViewSource, n: t.Node | null | undefined): boolean {
  return [...s.flow(n)].some((part) => {
    if (!member(part) && part.type !== "Identifier" && !call(part)) {
      return false;
    }
    if (ownsType(s, part, protectedType)) return true;
    const ref = s.ref(call(part) ? part.callee : part);
    if (!ref || !ref.keys.some((key) => protectedFact.test(key))) return false;
    if (ref.node.type === "Identifier") {
      const origin = s.binding(ref.node.name, ref.node);
      return !!origin && !origin.value && "params" in origin.scope &&
        origin.scope.params.some((p) => p === origin.declaration) &&
        !!origin.declaration.typeAnnotation;
    }
    return false;
  });
}

const solid = (s: ViewSource, n: t.Node | undefined | null) => {
  const origin = s.importOrigin(n);
  return origin &&
      /^(?:solid-js(?:\/store)?|@solidjs\/(?:signals|store))$/.test(
        origin.module,
      ) && !origin.keys.length
    ? origin.name
    : undefined;
};
type Cell = {
  call: t.CallExpression | t.OptionalCallExpression;
  node: t.VariableDeclarator;
  name: string;
  primitive: string;
  fact: boolean;
  notice: boolean;
};

function scan(
  s: ViewSource,
  styles: ReadonlyMap<string, string>,
  search: ReturnType<typeof sharedSearchProof>,
): Diagnostic[] {
  const found = new Map<string, Diagnostic>();
  const emit = (
    rule: Rule,
    node: t.Node,
    message: string,
    operation: string,
    owner: string,
  ) => {
    const pos = node.loc!.start;
    found.set(`${rule}:${pos.line}:${pos.column}`, {
      path: s.path,
      line: pos.line,
      column: pos.column + 1,
      rule,
      message,
      operation,
      owner,
    });
  };
  const cells = new Map<t.Node, Cell>();
  const handlers = new Set<t.Node>();
  const refs = new Set<t.Identifier>();
  const noticeRefs = new Set<t.Identifier>();
  const sinks: {
    node: t.Node;
    element?: t.JSXOpeningElement;
    key: string;
    notice: boolean;
  }[] = [];
  const binding = (n: t.Node | undefined | null) => {
    const ref = s.ref(n);
    return ref?.node.type === "Identifier"
      ? s.binding(ref.node.name, ref.node)?.declaration
      : undefined;
  };
  const operationTypes = /^(?:OperationReport|RequestFailure|FeedbackFailure)$/;
  const methods = new Set([
    "operationFailure",
    "operationFailureNote",
    "failureNote",
    "failureText",
  ]);
  const providerState = (node: t.Node) =>
    [...s.flow(node)].some((part) =>
      ownsType(
        s,
        part,
        /^(?:ProviderListState|ProviderList|ProviderSignIn|ProviderAccount)$/,
      ) ||
      call(part) && member(part.callee) &&
        /^(?:list|signIn|account)$/.test(s.key(part.callee) ?? "") &&
        ownsType(s, part.callee.object, /^ProviderControls$/)
    );
  const rawError = (node: t.Node) => {
    if (node.type === "NewExpression" || call(node)) {
      return /^(?:Error|TypeError|RangeError|AggregateError|DOMException)$/
        .test(
          s.global(node.callee) ?? "",
        );
    }
    if (node.type !== "Identifier") return false;
    const declaration = s.binding(node.name, node)?.declaration;
    return !!declaration && s.parent.get(declaration)?.type === "CatchClause";
  };
  const operationInput = (source: t.Node | null | undefined) => {
    const seen = new Set<t.Node>();
    const carriesFailure = (node: t.Node | null | undefined): boolean => {
      if (!node || seen.has(node)) return false;
      seen.add(node);
      // Follow the value being rendered, not every expression that its
      // enclosing JSX or callback happens to execute. The children of a
      // nested component are checked at their own sinks.
      if (
        node.type === "JSXElement" || node.type === "JSXFragment" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) return false;
      const type = s.typeOf(node);
      if (
        type?.type === "TSTypeReference" && ownsType(s, node, operationTypes)
      ) return true;
      if (
        rawError(node) || type?.type === "TSTypeReference" &&
          /^(?:Error|TypeError|RangeError|AggregateError|DOMException)$/.test(
            s.global(type.typeName) ?? "",
          )
      ) return true;
      const ref = s.ref(node);
      if (member(node)) {
        return /^(?:cause|error)$/.test(s.key(node) ?? "") &&
            providerState(node.object) || carriesFailure(node.object);
      }
      if (call(node)) {
        const origin = s.importOrigin(node.callee);
        if (
          origin?.module === "@otk/client" && !origin.keys.length &&
          methods.has(origin.name)
        ) return true;
        const fn = s.localFunction(node.callee);
        return (!!fn && s.output(fn).some(carriesFailure)) ||
          node.arguments.some(carriesFailure);
      }
      if (node.type === "Identifier") {
        const origin = s.origin(node);
        return carriesFailure(origin?.value) ||
          ref?.node !== node && carriesFailure(ref?.node);
      }
      if (node.type === "ConditionalExpression") {
        return carriesFailure(node.consequent) ||
          carriesFailure(node.alternate);
      }
      if (node.type === "LogicalExpression" && node.operator === "&&") {
        return carriesFailure(node.right);
      }
      if (node.type === "UnaryExpression" && node.operator === "!") {
        return false;
      }
      if (node.type === "BinaryExpression" && node.operator !== "+") {
        return false;
      }
      switch (node.type) {
        case "LogicalExpression":
        case "BinaryExpression":
          return carriesFailure(node.left) || carriesFailure(node.right);
        case "ObjectExpression":
          return node.properties.some(carriesFailure);
        case "ObjectProperty":
          return carriesFailure(node.value);
        case "ArrayExpression":
          return node.elements.some(carriesFailure);
        case "TemplateLiteral":
          return node.expressions.some(carriesFailure);
        case "SpreadElement":
          return carriesFailure(node.argument);
        case "ParenthesizedExpression":
        case "TSAsExpression":
        case "TSSatisfiesExpression":
        case "TSNonNullExpression":
        case "TSTypeAssertion":
          return carriesFailure(node.expression);
        case "AwaitExpression":
          return carriesFailure(node.argument);
        default:
          return false;
      }
    };
    return carriesFailure(source);
  };
  const checkOperationSink = (
    node: t.Node,
    source: t.Node | null | undefined,
    operation: string,
  ) => {
    if (operationInput(source)) {
      emit(
        "S8",
        node,
        "Operation failures belong in the application notification owner.",
        operation,
        "operation publication port",
      );
    }
  };
  const notificationBoundary = (node: t.Node, operation: string) =>
    emit(
      "S8",
      node,
      "Only the application notification owner can host or register a delivery.",
      operation,
      "applicationNotifications",
    );
  const inOwner = (node: t.Node, module: string, name: string) =>
    s.path === module &&
    [...s.functions(node)].some((fn) => s.functionName(fn) === name);
  const callbacks = (n: t.Node | null | undefined) => {
    const ref = s.ref(n);
    const fn = s.localFunction(
      ref?.node.type === "ArrayExpression" ? ref.node.elements[0] : n,
    );
    if (fn) handlers.add(fn);
  };
  for (const n of s.all) {
    if (call(n)) {
      const origin = s.importOrigin(n.callee);
      if (
        origin?.module === "@otk/client" && !origin.keys.length &&
        origin.name === "reportOperationDiagnostic" &&
        (!inOwner(
          n,
          "packages/ui/shell/notifications.ts",
          "applicationNotifications",
        ) ||
          !n.arguments[1] || !ownsType(s, n.arguments[1], /^OperationReport$/))
      ) {
        emit(
          "S8",
          n,
          "Publish the captured operation report, not rendered failure details.",
          "reportOperationDiagnostic",
          "operation publication port",
        );
      }
    }
    if (
      n.type === "NewExpression" && s.global(n.callee) === "Notification" &&
      !inOwner(n, "packages/ui/features/notify/os.ts", "registerOsChannel")
    ) {
      notificationBoundary(n, "Notification");
    }
    if (
      call(n) && member(n.callee) && s.key(n.callee) === "registerChannel" &&
      ownsType(s, n.callee.object, /^NotificationHub$/)
    ) {
      const descriptor = s.ref(n.arguments[0])?.node;
      const id = descriptor?.type === "ObjectExpression" &&
        descriptor.properties.find(
          (part) =>
            part.type === "ObjectProperty" && !part.computed &&
            (part.key.type === "Identifier" && part.key.name === "id" ||
              s.staticKey(part.key) === "id"),
        );
      const channel = id && id.type === "ObjectProperty" &&
        s.staticKey(id.value);
      const adapter = channel === "toast"
        ? "registerToastChannel"
        : channel === "sound"
        ? "registerSoundChannel"
        : channel === "os"
        ? "registerOsChannel"
        : undefined;
      if (
        !adapter ||
        !inOwner(n, `packages/ui/features/notify/${channel}.ts`, adapter)
      ) {
        notificationBoundary(n, "registerChannel");
      }
    }
    if (n.type === "JSXOpeningElement") {
      const source = s.importOrigin(n.name);
      if (
        source?.module === "packages/ui/components/ActionButton.tsx" &&
        [...s.flow(s.jsxValue(n, "action"))].some((part) => {
          if (!call(part)) return false;
          const origin = s.importOrigin(part.callee);
          return origin?.module === "packages/ui/keyboard/context.tsx" &&
            origin.name === "ownedAction" &&
            s.string(part.arguments[0]) === "providers.refresh";
        })
      ) {
        for (const attr of n.attributes) {
          if (
            attr.type === "JSXAttribute" && jsxKey(attr) === "onFeedback" ||
            attr.type === "JSXSpreadAttribute" &&
              [...s.flow(attr.argument)].some((part) =>
                (part.type === "ObjectProperty" ||
                  part.type === "ObjectMethod") &&
                (part.computed ? s.staticKey(part.key) : s.string(part.key) ??
                    (part.key.type === "Identifier"
                      ? part.key.name
                      : undefined)) === "onFeedback"
              )
          ) {
            emit(
              "S8",
              attr,
              "Provider Retry must keep the default operation feedback path.",
              "onFeedback",
              "operation publication port",
            );
          }
        }
      }
      if (
        source?.module.endsWith("/surface/Toast.tsx") &&
        !inOwner(n, "packages/ui/components/Toasts.tsx", "Toasts")
      ) {
        notificationBoundary(n, "Toast");
      }
      if (source?.module.endsWith("/components/Toasts.tsx")) {
        const model = n.attributes.find((attr) =>
          attr.type === "JSXAttribute" && jsxKey(attr) === "model"
        );
        const value = model?.type === "JSXAttribute" &&
          model.value?.type === "JSXExpressionContainer" &&
          model.value.expression;
        if (
          !inOwner(n, "packages/ui/shell/Shell.tsx", "Shell") ||
          !value || ![...s.flow(value)].some((part) =>
            call(part) &&
            s.importOrigin(part.callee)?.module ===
              "packages/ui/shell/notifications.ts" &&
            s.importOrigin(part.callee)?.name === "applicationNotifications"
          )
        ) {
          notificationBoundary(n, "Toasts");
        }
      }
    }
    if (n.type === "JSXSpreadAttribute") {
      checkOperationSink(n, n.argument, "JSX spread");
    }
    if (
      n.type === "JSXExpressionContainer" &&
      n.expression.type !== "JSXEmptyExpression"
    ) {
      const parent = s.parent.get(n);
      if (parent?.type === "JSXAttribute" && !event.test(jsxKey(parent))) {
        checkOperationSink(parent, n.expression, jsxKey(parent));
      } else if (
        parent?.type === "JSXElement" || parent?.type === "JSXFragment"
      ) {
        checkOperationSink(n, n.expression, "JSX content");
      }
    }
    if (n.type === "AssignmentExpression" && member(n.left)) {
      const key = s.key(n.left);
      if (
        key &&
        /^(?:textContent|innerText|innerHTML|outerHTML|title|aria\w+)$/.test(
          key,
        )
      ) {
        checkOperationSink(n, n.right, key);
      }
    }
    if (call(n) && member(n.callee)) {
      const key = s.key(n.callee);
      if (
        key &&
        /^(?:setAttribute|append|prepend|replaceChildren|insertAdjacentHTML)$/
          .test(key)
      ) {
        for (const value of n.arguments) checkOperationSink(n, value, key);
      }
    }
    if (n.type === "VariableDeclarator" && call(n.init)) {
      const primitive = solid(s, n.init.callee);
      if (
        primitive &&
        /^(?:createSignal|createStore|createMutable|createMemo|createComputed)$/
          .test(primitive)
      ) {
        const id = n.id.type === "ArrayPattern" ? n.id.elements[0] : n.id;
        if (id?.type === "Identifier") {
          const notice = ownsType(s, id, noticeType) ||
            !!n.init.typeParameters?.params.some((type) => {
              const origin = type.type === "TSTypeReference" &&
                s.importOrigin(type.typeName);
              return origin &&
                /^@otk\/(?:client|protocol)$/.test(origin.module) &&
                noticeType.test(origin.name);
            });
          cells.set(n.init, {
            call: n.init,
            node: n,
            primitive,
            name: id.name,
            fact: readsDomain(s, n.init.arguments[0]),
            notice,
          });
        }
      }
    }
    if (call(n) && listener(s, n)) callbacks(n.arguments[1]);
    if (n.type === "JSXOpeningElement") {
      const notice = noticeName.test(component(s, n)) ||
        n.attributes.some((a) =>
          a.type === "JSXAttribute" &&
          (jsxKey(a) === "role" &&
              /^(?:alert|status)$/.test(
                a.value ? s.staticKey(a.value) ?? "" : "",
              ) ||
            /^data-(?:[\w-]+-)?notice$/.test(jsxKey(a)))
        );
      for (const a of n.attributes) {
        if (a.type !== "JSXAttribute") continue;
        const key = jsxKey(a);
        const expression = a.value?.type === "JSXExpressionContainer"
          ? a.value.expression
          : undefined;
        if (!expression) continue;
        if (event.test(key)) callbacks(expression);
        if (key === "ref") {
          const id = binding(expression);
          if (id) {
            refs.add(id);
            if (notice) noticeRefs.add(id);
          }
        } else if (!event.test(key)) {
          sinks.push({ node: expression, element: n, key, notice });
        }
      }
    }
    if (n.type === "JSXExpressionContainer") {
      const parent = s.parent.get(n);
      if (parent?.type === "JSXElement") {
        const name = component(s, parent.openingElement);
        sinks.push({
          node: n.expression,
          key: "children",
          notice: noticeName.test(name),
        });
      }
    }
  }
  const cellAt = (n: t.Node | undefined | null) => {
    const ref = s.ref(n);
    return { cell: ref && cells.get(ref.node), keys: ref?.keys ?? [] };
  };
  for (const { node, element, key, notice } of sinks) {
    const rawInstance = rawInstanceLabel(s, node, key);
    if (rawInstance) {
      emit(
        "S24",
        rawInstance,
        "Use the shared instance label instead of the routing ID or wire label.",
        key,
        "instanceLabel",
      );
    }
    for (const n of s.flow(node)) {
      // Look through both the accessor invocation and immutable aliases.
      const { cell, keys } = cellAt(call(n) ? n.callee : n);
      if (!cell || keys[0] === "1") continue;
      if (
        !/^(?:createMemo|createComputed)$/.test(cell.primitive) && (
          notice &&
            /^(?:children|when|notice|feedback|hidden|failure|error|value)$/
              .test(key) ||
          noticeBinding.test(cell.name) &&
            /^(?:when|notice|feedback|hidden)$/.test(key)
        )
      ) cell.notice = true;
      if (
        protectedFact.test(cell.name) &&
          /^(?:when|each|state|items|rows|enabled|active|selected|disabled|value|\w+State|\w+Count|\w+Selection|\w+Rows|\w+Order)$/
            .test(key) ||
        protectedFact.test(key)
      ) cell.fact = true;
    }
    if (element) {
      for (const issue of derivations(s, { node, element, key })) {
        emit(
          "S4",
          issue.node,
          `${issue.fact} is already owned by ${issue.owner}. Render its projection, not a second derivation.`,
          issue.operation,
          issue.owner,
        );
      }
    }
  }
  const notice = (n: t.Node) => {
    const id = binding(n);
    return !!id && noticeRefs.has(id) || ownsType(s, n, noticeType);
  };
  const noticeWrite = (n: t.Node, operation: string) => {
    emit(
      "S7",
      n,
      "Notice visibility must follow owner state. Dispatch a retry/dismiss/discard intent instead of showing or hiding it.",
      operation,
      "feedback / notification owner",
    );
  };
  const mutate = (n: t.Node, operation: string) => {
    emit(
      "S3",
      n,
      "Handler changes state or DOM directly. Dispatch the owning command/intent; bind DOM to its resulting state.",
      operation,
      "command / intent owner",
    );
  };
  // Include helpers called directly by the registered callback, not arbitrary
  // methods merely named like an intent. Do not infer interprocedural order.
  const pending = [...handlers];
  for (let idx = 0; idx < pending.length; idx++) {
    for (const n of nodes(pending[idx])) {
      if (!call(n) || !s.live(n)) continue;
      const fn = s.localFunction(n.callee);
      if (fn && !handlers.has(fn)) {
        handlers.add(fn);
        pending.push(fn);
      }
    }
  }
  for (const n of s.all) {
    const raw = rawEvidence(s, n);
    if (raw) {
      emit(
        "S2",
        n,
        "Do not read native or transport evidence in a view. Consume published state or use its typed intent port.",
        raw,
        "client publication / transport owner",
      );
    }
    const measure = layoutEffect(s, n);
    if (measure) {
      emit(
        "S5",
        n,
        "Measurement drives behaviour outside its layout owner. Use intrinsic CSS or the existing layout port.",
        measure,
        "viewport / overflow / overlay positioning",
      );
    }
    const effect = schedulerEffect(s, n);
    if (effect) {
      emit(
        "S6",
        n,
        "A browser effect starts in a view. Use an owned clock/browser effect with cleanup and bind to its published result.",
        effect,
        "clock / browser lifetime owner",
      );
    }
    if (call(n)) {
      const { cell, keys } = cellAt(n.callee);
      if (cell && keys[0] === "1" && readsDomain(s, n.arguments[0])) {
        cell.fact = true;
      }
    }
  }
  for (const n of s.all) {
    if (
      (call(n) || n.type === "AssignmentExpression" ||
        n.type === "UpdateExpression") && !s.live(n)
    ) continue;
    if (call(n)) {
      const { cell, keys } = cellAt(n.callee);
      const inHandler = [...s.functions(n)].some((fn) => handlers.has(fn));
      if (cell && keys[0] === "1") {
        if (cell.notice) noticeWrite(n, `setter for ${cell.name}`);
        else if (cell.fact && inHandler) mutate(n, `setter for ${cell.name}`);
      }
      for (const arg of n.arguments) {
        const forwarded = cellAt(arg);
        if (forwarded.cell?.notice && forwarded.keys[0] === "1") {
          noticeWrite(n, `forwarded setter for ${forwarded.cell.name}`);
        }
      }
      if (!member(n.callee)) continue;
      const field = s.key(n.callee) ?? "";
      const object = n.callee.object;
      if (
        notice(object) &&
        /^(?:show|hide|showPopover|hidePopover|push|clear|setAttribute|removeAttribute|toggleAttribute)$/
          .test(field)
      ) noticeWrite(n, field);
      else if (inHandler) {
        const target = s.ref(object);
        if (
          mutatesDOM.test(field) &&
            (nodeReceiver(s, object) || field === "showModal" ||
              field === "showPopover" || field === "hidePopover") &&
            !nativePopoverClose(s, n) ||
          target?.keys.at(-1) === "classList" &&
            /^(?:add|remove|toggle|replace)$/.test(field) ||
          storeMutators.test(field) &&
            (readsDomain(s, object) || cellAt(object).cell?.fact)
        ) mutate(n, field);
      }
    } else if (
      n.type === "AssignmentExpression" || n.type === "UpdateExpression"
    ) {
      const target = n.type === "AssignmentExpression" ? n.left : n.argument;
      if (!member(target)) continue;
      const path = s.ref(target);
      const key = s.key(target) ?? "";
      const root = path?.node ?? target.object;
      if (notice(root) && /^(?:hidden|display|open|aria\w+)$/.test(key)) {
        noticeWrite(n, key);
      } else if ([...s.functions(n)].some((fn) => handlers.has(fn))) {
        const id = binding(root);
        const dom = nodeReceiver(s, target.object) || !!id && refs.has(id);
        const nativeInputReset =
          s.path === "packages/ui/features/prompt/attachments.tsx" &&
          key === "value" &&
          n.type === "AssignmentExpression" && s.staticKey(n.right) === "" &&
          path?.keys.includes("currentTarget");
        if (
          !nativeInputReset &&
          (dom && (writesDOM.test(key) || path?.keys.includes("style")) ||
            readsDomain(s, target) || cellAt(target).cell?.fact)
        ) mutate(n, key);
      }
    } else if (
      n.type === "JSXAttribute" && n.value?.type === "JSXExpressionContainer"
    ) {
      const { cell, keys } = cellAt(n.value.expression);
      if (cell?.notice && keys[0] === "1") {
        noticeWrite(n, `forwarded setter for ${cell.name}`);
      }
    }
  }
  for (const cell of cells.values()) {
    const { node, primitive, name } = cell;
    if (cell.notice) noticeWrite(node, `${primitive} for ${name}`);
    else if (cell.fact) {
      if (/^(?:createMemo|createComputed)$/.test(primitive)) {
        const callback = s.localFunction(cell.call.arguments[0]);
        if (
          !callback ||
          !s.output(callback).some((out) =>
            [...s.flow(out)].some((n) =>
              n.type === "ConditionalExpression" &&
                [n.consequent, n.alternate].every((v) =>
                  v.type === "StringLiteral"
                ) ||
              n.type === "ObjectExpression" &&
                n.properties.some((p) => p.type === "SpreadElement") ||
              call(n) && tail(s, n.callee) === "structuredClone"
            )
          )
        ) continue;
      }
      emit(
        "S1",
        node,
        `This view owns a copy of ${name}. Read the published fact and send changes back as intents.`,
        primitive,
        "owner of the copied publication",
      );
    }
  }
  disclosures(s, (node, operation) => {
    const row = disclosureDiagnostic(s, node, operation);
    found.set(`S9:${row.line}:${row.column - 1}`, row);
  }, search);
  inFlowNotices(s, styles, (node, operation) =>
    emit(
      "S10",
      node,
      "Keep transient notice text in a persistent semantic slot or its notification owner.",
      operation,
      "indicator / reserved slot / toast",
    ));
  editorPlaceholders(s, (node, operation) =>
    emit(
      "S11",
      node,
      "Keep placeholders out of the editable document. Bind the owner's empty fact to a sibling hint.",
      operation,
      "EditorPlaceholder / native field",
    ));
  visuals(
    s,
    (node, operation) =>
      emit(
        "S13",
        node,
        "A painted status or detail affordance needs its owning fact on every render path.",
        operation,
        "status or content publication",
      ),
  );
  interactionRow(
    s,
    styles,
    (node, operation) =>
      emit(
        "S14",
        node,
        "Keep composer controls in reserved tracks on one explicit row.",
        operation,
        "Prompt / OverflowRow",
      ),
  );
  helpAdmission(
    s,
    (node, operation) =>
      emit(
        "S15",
        node,
        "Passive help borrows admission from the Popover layer owner.",
        operation,
        "Popover / TooltipHost",
      ),
  );
  statusCopy(
    s,
    (node, operation) =>
      emit(
        "S20",
        node,
        "Supply explicit status or help copy instead of rewriting an action name.",
        operation,
        "presentation copy owner",
      ),
  );
  sessionOwnerVerdicts(s, (node, operation) =>
    emit(
      "S19",
      node,
      "Bind the published verdict for the same session identity.",
      operation,
      "session delivery / failure placement",
    ));
  return [...found.values()];
}

function disclosureDiagnostic(
  file: ViewSource,
  node: t.Node,
  operation: string,
): Diagnostic {
  const { line, column } = node.loc!.start;
  return {
    path: file.path,
    line,
    column: column + 1,
    rule: "S9",
    message:
      "Use the shared disclosure trigger and its authoritative state port.",
    operation,
    owner: "Disclosure / disclosure owner",
  };
}

/** Pure entry used by the architecture tier and the offline CLI. */
export function inspect(sources: ReadonlyMap<string, string>): Diagnostic[] {
  const files = new Map<string, ViewSource>();
  for (const [path, text] of sources) {
    if (isViewSource(path) || isProjectionSource(path)) {
      files.set(path, new ViewSource(path, text, files));
    }
  }
  const styles = new Map(
    [...sources].filter(([path]) => path.endsWith(".css")),
  );
  const search = sharedSearchProof(files);
  const paintFindings: Diagnostic[] = [...styles].flatMap(([path, css]) =>
    uiRoots.some((root) => path.startsWith(root))
      ? horizontalSelectionPaint(path, css).map((selector) => ({
        path,
        line: 1,
        column: 1,
        rule: "S22" as const,
        message:
          "Bind horizontal selection paint through the shared selection primitive.",
        operation: selector,
        owner: "selection primitive",
      }))
      : []
  );
  const findings = paintFindings.concat([...files.values()].flatMap((file) => {
    const findings = isViewSource(file.path) ? scan(file, styles, search) : [];
    for (const node of composerFocusBypasses(file)) {
      const { line, column } = node.loc!.start;
      findings.push({
        path: file.path,
        line,
        column: column + 1,
        rule: "S23",
        message:
          "The composer owns its editor focus; publish the UI state instead.",
        operation: "composer focus bypass",
        owner: "composer",
      });
    }
    catalogAdmission(file, (node, operation) => {
      const { line, column } = node.loc!.start;
      findings.push({
        path: file.path,
        line,
        column: column + 1,
        rule: "S16",
        message:
          "Admit choices only from a tagged owner publication carrying usable values.",
        operation,
        owner: "catalog owner",
      });
    });
    collectionSummaries(file, (node, operation) =>
      findings.push({
        path: file.path,
        line: node.loc!.start.line,
        column: node.loc!.start.column + 1,
        rule: "S12",
        message:
          "Read this summary from the same published projection as its rows.",
        operation,
        owner: "collection membership owner",
      }));
    taskNavigationContract(file, (node, rule, operation) =>
      findings.push({
        path: file.path,
        line: node.loc!.start.line,
        column: node.loc!.start.column + 1,
        rule,
        message: rule === "S17"
          ? "Use the task navigation or Discovered membership publication."
          : rule === "S18"
          ? "Forward the captured task-create intent to its single operation."
          : "Bind the published verdict for the same task or session identity.",
        operation,
        owner: "task navigation",
      }));
    releaseOutcomes(file, (node, operation) =>
      findings.push({
        path: file.path,
        line: node.loc!.start.line,
        column: node.loc!.start.column + 1,
        rule: "S21",
        message:
          "Publish refused actions with a reason through the release owner.",
        operation,
        owner: "shell navigation",
      }));
    return findings;
  }));
  for (const [file, sites] of search.diagnostics()) {
    for (const { node, operation } of sites) {
      findings.push(disclosureDiagnostic(file, node, operation));
    }
  }
  return findings.sort((
    a,
    b,
  ) =>
    a.path < b.path
      ? -1
      : a.path > b.path
      ? 1
      : a.line - b.line || a.column - b.column || a.rule.localeCompare(b.rule)
  );
}

export function areaOf(path: string): string {
  if (/^packages\/ui\/(?:terminal|features\/terminal)\//.test(path)) {
    return "Terminal";
  }
  if (/(?:\/notify\/|notification|\/Toasts\.|\/toast\.)/i.test(path)) {
    return "Notifications";
  }
  if (
    /(?:\/Work|\/work[-.]|\/Tool(?!tip)|\/tools\/|\/Message|\/Transcript|\/Turn|\/Code|\/[Dd]iff|\/Markdown|\/Reasoning|highlight\/)/
      .test(path)
  ) return "Work/transcript";
  if (
    /(?:\/Project|\/Sidebar|\/Session(?:s|Tree|Row)|\/Task|\/Timeline|\/sessions\.|\/timeline\.|\/programs\.)/
      .test(path)
  ) return "Sidebar/navigation";
  if (
    /(?:\/Prompt|\/prompt[-./]|\/Question|\/Permission|\/SessionView|\/Composer|\/Draft|\/Editor|\/Subagents|\/LiveWork)/
      .test(path)
  ) return "Composer/attention";
  if (/^(?:web\/src\/|packages\/ui\/(?:state|shell)\/)/.test(path)) {
    return "Shell/bootstrap";
  }
  return "Shared UI";
}

export function report(
  diagnostics: Diagnostic[],
  files: number,
  current: Mode = mode,
) {
  const counts = () => ({
    S1: 0,
    S2: 0,
    S3: 0,
    S4: 0,
    S5: 0,
    S6: 0,
    S7: 0,
    S8: 0,
    S9: 0,
    S10: 0,
    S11: 0,
    S12: 0,
    S13: 0,
    S14: 0,
    S15: 0,
    S16: 0,
    S17: 0,
    S18: 0,
    S19: 0,
    S20: 0,
    S21: 0,
    S22: 0,
    S23: 0,
    S24: 0,
  });
  const byRule = counts();
  const byArea: Record<string, ReturnType<typeof counts>> = Object.fromEntries(
    [
      "Composer/attention",
      "Work/transcript",
      "Sidebar/navigation",
      "Shell/bootstrap",
      "Shared UI",
      "Terminal",
      "Notifications",
    ].map((name) => [name, counts()]),
  );
  for (const d of diagnostics) {
    byRule[d.rule]++;
    byArea[areaOf(d.path)][d.rule]++;
  }
  return {
    mode: current,
    files,
    total: diagnostics.length,
    byRule,
    byArea,
    diagnostics: diagnostics.map((d) => ({
      ...d,
      name: rules[d.rule],
      area: areaOf(d.path),
    })),
  };
}

export function render(
  diagnostics: Diagnostic[],
  files: number,
  output = console.log,
  current: Mode = mode,
): number {
  for (const d of diagnostics) {
    output(
      `${d.path}:${d.line}:${d.column}: [${d.rule}] ${d.message} (${d.operation}; ${d.owner})`,
    );
  }
  output(
    `state-lint (${current}): ${diagnostics.length} findings in ${files} files`,
  );
  return verdict(diagnostics, current);
}

export const verdict = (diagnostics: Diagnostic[], current: Mode = mode) =>
  diagnostics.some(({ rule }) =>
      rule === "S8" || rule === "S9" || rule === "S11" || rule === "S12" ||
      rule === "S13" || rule === "S14" || rule === "S15" || rule === "S16" ||
      rule === "S17" || rule === "S18" || rule === "S19" || rule === "S20" ||
      rule === "S21" || rule === "S22" || rule === "S23" || rule === "S24" ||
      rule !== "S10" && current === "fail"
    )
    ? 1
    : 0;

if (import.meta.main) {
  if (
    Deno.args.length && (Deno.args.length !== 1 || Deno.args[0] !== "--json")
  ) {
    console.error("Usage: deno task lint:state [--json]");
    Deno.exit(2);
  }
  const files = await lintSources();
  const diagnostics = inspect(files);
  if (Deno.args.includes("--json")) {
    console.log(JSON.stringify(report(diagnostics, files.size), null, 2));
  } else render(diagnostics, files.size);
  Deno.exit(verdict(diagnostics));
}

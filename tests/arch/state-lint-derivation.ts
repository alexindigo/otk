// SPDX-License-Identifier: LGPL-3.0-only
import { call, member, ViewSource } from "./state-lint-source.ts";
import { selectorInput } from "./entity-lamp.ts";
import { verifiedCrumbLamp } from "./state-lint-crumb-lamp.ts";
import { nodes, property, type t } from "./syntax.ts";

export const tail = (s: ViewSource, n: t.Node | undefined | null) => {
  const ref = s.ref(n);
  return ref?.keys.at(-1) ?? (ref && property(ref.node));
};
export const component = (s: ViewSource, n: t.JSXOpeningElement) => {
  const origin = s.importOrigin(n.name);
  return origin?.name !== "default" && origin?.name || tail(s, n.name) || "";
};

export type Derivation = {
  node: t.Node;
  fact: string;
  owner: string;
  operation: string;
};
type Sink = { node: t.Node; element: t.JSXOpeningElement; key: string };
type Contract = {
  fact: string;
  owner: string;
  at: (s: ViewSource, sink: Sink) => boolean;
  transform: (s: ViewSource, n: t.Node, sink: Sink) => string | undefined;
};

const domainCollection =
  /^(?:(?:all|visible|project|task|session|active|inactive|archived|displayed|sorted|grouped)*(?:rows|items|sessions|projects|tasks|runs|segments|failures|entries))$/i;
const timeInput =
  /^(?:now|startedAt|start|end|finishedAt|runStartedAt|updatedAt|visitedAt|lastVisitedAt)$/;
const projectionCall = (s: ViewSource, n: t.Node) =>
  call(n) ? s.importOrigin(n.callee) : undefined;
const usesField = (s: ViewSource, n: t.Node, fields: RegExp) =>
  [...s.flow(n)].some((x) => {
    if (member(x)) return fields.test(s.key(x) ?? "");
    if (x.type === "Identifier") {
      const parent = s.parent.get(x);
      if (
        parent?.type === "ObjectProperty" && parent.key === x &&
        !parent.computed
      ) return false;
      return fields.test(tail(s, x) ?? "");
    }
    return false;
  });

function hasEnclosing(s: ViewSource, n: t.Node, name: string): boolean {
  for (let parent = s.parent.get(n); parent; parent = s.parent.get(parent)) {
    if (
      parent.type === "JSXElement" &&
      component(s, parent.openingElement) === name
    ) return true;
  }
  return false;
}

function collectionFact(s: ViewSource, sink: Sink): boolean {
  // Do not infer a collection contract from an arbitrary field called state.
  // Recognize the public derivation or an actual typed/structural state port.
  return [...s.flow(sink.node)].some((n) => {
    const origin = projectionCall(s, n);
    if (
      origin?.module === "@otk/client" &&
      /^(?:projectContents|sessionContents)$/.test(origin.name)
    ) return true;
    if (!call(n) && !member(n)) return false;
    const ref = s.ref(call(n) ? n.callee : n);
    if (!ref) return false;
    const type = s.typeOf(ref.node);
    if (!type || !ref.keys.length) return false;
    if (type.type === "TSTypeReference") {
      const owner = s.importOrigin(type.typeName);
      if (
        owner?.module === "@otk/client" && owner.name === "ServerResources" &&
        ref.keys.at(-1) === "projectContents"
      ) return true;
    }
    const result = s.typeOf(n);
    if (result?.type === "TSTypeReference") {
      const owner = s.importOrigin(result.typeName);
      if (
        owner?.module === "@otk/client" &&
        /^(?:ProjectContents|CollectionState|CollectionReadiness)$/.test(
          owner.name,
        )
      ) return true;
    }
    return result?.type === "TSUnionType" &&
      ["loading", "empty", "items", "unavailable"].every((state) =>
        result.types.some((p) =>
          p.type === "TSLiteralType" && p.literal.type === "StringLiteral" &&
          p.literal.value === state
        )
      );
  });
}

function collectionSink(s: ViewSource, x: Sink) {
  if (x.key !== "when" || !/^(?:Show|Match)$/.test(component(s, x.element))) {
    return false;
  }
  const fallback = s.attr(x.element, "fallback");
  const body = s.parent.get(x.element);
  const empty =
    /\b(?:No (?:matching )?(?:(?:open|available) )?(?:sessions|projects|tasks)|start a new session)\b/i;
  for (
    const target of [fallback, body?.type === "JSXElement" ? body.children : []]
      .flat()
  ) {
    if (
      target &&
      [...nodes(target)].some((n) =>
        (n.type === "JSXText" || n.type === "StringLiteral") &&
        empty.test(n.value)
      )
    ) return true;
  }
  return false;
}

const workSource =
  /^(?:run|runs|workRuns|segments?|failures?|replySources|replyAgents|start|end|startedAt|finishedAt)$/i;
const workTransform =
  /^(?:workRuns|workLogBookkeeping|passiveRecord|permissionTool|toolWaitingForPermission|workDuration|workTiming)$/;
const order = /^(?:sort|toSorted|filter|reduce|reduceRight|some|every)$/;

const contracts: Contract[] = [
  {
    fact: "Entity lamp",
    owner: "entity state",
    at: (s, x) =>
      x.key === "state" &&
      /^(?:StatusLight|LiveLink)$/.test(component(s, x.element)),
    transform(s, n, sink) {
      if (n !== sink.node) return;
      const selector = component(s, sink.element) === "StatusLight"
        ? "lamp"
        : "sessionComposerLink";
      if (
        !(selector === "lamp" && verifiedCrumbLamp(s, sink.element)) &&
        !selectorInput(s, n, selector)
      ) {
        return `bind ${selector} to the canonical entity publication`;
      }
    },
  },
  {
    fact: "Collection readiness",
    owner: "ServerResources / collection owner",
    at: collectionSink,
    transform(s, n, sink) {
      if (collectionFact(s, sink)) return;
      if (
        member(n) &&
        ((s.key(n) === "length" && usesField(s, n.object, domainCollection)) ||
          s.key(n) === "selection")
      ) {
        return s.key(n) === "selection"
          ? "route selection used as readiness"
          : "collection length used as readiness";
      }
    },
  },
  {
    fact: "Reply footer summary",
    owner: "reply presentation",
    at: (s, x) =>
      (x.key === "each" && component(s, x.element) === "For" ||
        x.key === "agents") && hasEnclosing(s, x.element, "MessageFooter"),
    transform(s, n) {
      if (
        (member(n) || n.type === "Identifier") &&
        /^(?:replySources|replyAgents|toolCalls)$/.test(tail(s, n) ?? "")
      ) {
        return "per-call reply sources in the footer";
      }
    },
  },
  {
    fact: "Entity row membership, count or order",
    owner: "entity state / inbox projection",
    at: (s, x) =>
      (x.key === "each" &&
        /^(?:For|VirtualList)$/.test(component(s, x.element))) ||
      /^(?:rows|items|count|unseenCount|keys|order)$/.test(x.key) ||
      x.key === "when" && /^(?:Show|Match)$/.test(component(s, x.element)),
    transform(s, n) {
      if (
        n.type === "BinaryExpression" &&
        /^(?:===|!==|==|!=)$/.test(n.operator) &&
        [n.left, n.right].some((arg) =>
          /^(?:busy|idle|retry)$/.test(s.staticKey(arg) ?? "")
        ) &&
        [n.left, n.right].some((arg) =>
          member(arg) && s.key(arg) === "status" &&
          usesField(
            s,
            arg.object,
            /^(?:meta|metadata|raw|session|project|entry)$/,
          )
        )
      ) return "native status chooses row visibility";
      if (!call(n)) return;
      const field = tail(s, n.callee) ?? "";
      if (
        !member(n.callee) || !order.test(field) ||
        !usesField(s, n.callee.object, domainCollection)
      ) return;
      if (
        n.arguments.some((arg) =>
          usesField(
            s,
            arg,
            /^(?:attention|supervision|unseen|status|activity|createdAt|updatedAt|work|rank|priority|runStartedAt|lastVisitedAt|projectGroup)$/,
          )
        )
      ) {
        return `${field} on domain rows using status, rank or clocks`;
      }
    },
  },
  {
    fact: "Work timing and run summary",
    owner: "shell Work model",
    at: (s, x) =>
      /^(?:Work|Run|TimeText|SidebarTimer)/.test(component(s, x.element)) ||
      /^(?:workRuns|segments|run|failures)$/.test(x.key) ||
      x.key === "each" && /(?:\/Work|work-)/.test(s.path),
    transform(s, n) {
      if (call(n)) {
        const key = tail(s, n.callee) ?? "";
        if (
          workTransform.test(key) && n.arguments.some((arg) =>
            usesField(
              s,
              arg,
              /^(?:part|parts|runs?|segments?|record|records|session|messages)$/,
            )
          )
        ) return key;
        if (
          order.test(key) && member(n.callee) &&
          usesField(s, n.callee.object, workSource) &&
          n.arguments.some((arg) =>
            usesField(s, arg, /^(?:start|end|failed|failure|status|id|kind)$/)
          )
        ) return `${key} Work facts`;
      }
      if (
        n.type === "BinaryExpression" &&
        ["-", "<", ">", "<=", ">="].includes(n.operator) &&
        usesField(s, n, timeInput)
      ) {
        return "compare or subtract raw time inputs";
      }
    },
  },
  {
    fact: "Sidebar timing kind",
    owner: "sidebar timing projection",
    at: (s, x) =>
      component(s, x.element) === "SidebarTimer" && x.key === "value",
    transform(s, n) {
      if (call(n) && tail(s, n.callee) === "sidebarTimer") {
        const origin = s.importOrigin(n.callee);
        if (origin?.module !== "@otk/client") return "choose timer in the view";
      }
      if (
        n.type === "ConditionalExpression" &&
        usesField(s, n.test, /^(?:status|lamp|runStartedAt|visitedAt)$/)
      ) return "choose timer kind from status or visit time";
    },
  },
];

export function derivations(s: ViewSource, sink: Sink): Derivation[] {
  const found: Derivation[] = [];
  for (const { fact, owner, at, transform } of contracts) {
    if (!at(s, sink)) continue;
    for (const n of s.flow(sink.node)) {
      const operation = transform(s, n, sink);
      if (operation) {
        found.push({ node: n, fact, owner, operation });
        break;
      }
    }
  }
  return found;
}

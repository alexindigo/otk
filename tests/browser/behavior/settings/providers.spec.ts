// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExternalToolRow,
  HarnessInstance,
  ProviderIntegration,
} from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { Frame } from "../../fixtures/wire.ts";
import type { Page } from "@playwright/test";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
import { clipboard, contextMenu, copied, pick } from "../../pages/menus.ts";
import {
  clickSignInLink,
  openSignInLinkMenu,
  signInOutput,
} from "../../pages/provider-sign-in-link.ts";
import { join } from "node:path";

test.use({ profile: "contract-core" });

const provider: ProviderIntegration = {
  id: "example",
  name: "Example provider",
  methods: [{ kind: "key", label: "API key" }],
  connections: [{
    kind: "credential",
    id: "example-account",
    label: "Example account",
    method: "key",
    needsAuth: false,
  }],
};

async function fixture(page: Page, externalTools = false) {
  const target: HarnessInstance = {
    id: "host",
    label: "Host",
    kind: "external",
    version: "fake",
    status: "connected",
    capabilities: externalTools
      ? ["providers", "externalTools"]
      : ["providers"],
    providerGeneration: "fixture-generation",
  };
  const requests: {
    method: string;
    params: unknown;
    settle(outcome: unknown): void;
  }[] = [];
  let changed: () => void;
  await page.routeWebSocket("**/api/ws", (socket) => {
    changed = () => socket.send(JSON.stringify({ t: "providers.changed" }));
    const server = socket.connectToServer();
    server.onMessage((message) => {
      const frame = parseWsTestFrame(message);
      if (frame.t === "welcome") {
        frame.roster = { default: "host", instances: [target] };
        socket.send(JSON.stringify(frame));
      } else if (frame.t === "harness") {
        socket.send(JSON.stringify({ ...frame, target }));
      } else socket.send(message);
    });
    socket.onMessage((message) => {
      const frame = parseWsTestFrame<Frame>(message);
      if (frame.t !== "request" || !frame.method?.startsWith("providers.")) {
        server.send(message);
        return;
      }
      const settle = (outcome: unknown) =>
        socket.send(JSON.stringify({
          t: "request.result",
          ref: frame.ref,
          seq: 1,
          outcome,
        }));
      if (frame.method === "providers.watch") {
        settle({ ok: true, result: null });
      } else {requests.push({
          method: frame.method,
          params: frame.params,
          settle,
        });}
    });
  });
  return {
    changed: () => changed(),
    async take(method: string) {
      const index = () =>
        externalTools
          ? requests.findIndex((request) => request.method === method)
          : requests[0]?.method === method
          ? 0
          : -1;
      await expect.poll(index).toBeGreaterThanOrEqual(0);
      const [{ params, settle }] = requests.splice(index(), 1);
      return {
        params,
        ok: (result: unknown) => settle({ ok: true, result }),
        fail: (diagnosticID: string, details: string) =>
          settle({
            ok: false,
            error: {
              code: "providers.fixture",
              diagnosticID,
              diagnosticSource: "server",
              retry: "new-intent",
              facts: { reason: "The provider request was refused", details },
            },
          }),
      };
    },
  };
}

async function settings(page: Page, url: string) {
  await page.goto(url);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  return page.getByRole("region", { name: "Providers", exact: true });
}

async function captureSignInScene(
  page: Page,
  provider: ReturnType<Page["getByRole"]>,
  state: "mismatch" | "compatible",
  changeTheme: (theme: string) => Promise<unknown>,
) {
  const output = process.env.OTK_PROVIDER_SIGNIN_SHOTS;
  if (!output) return;
  for (
    const [theme, id] of [["dark", "otk-dark"], ["linen", "otk-light"], [
      "stone",
      "otk-stone",
    ]]
  ) {
    await changeTheme(id);
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", id);
    await provider.scrollIntoViewIfNeeded();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: join(output, `provider-signin-${state}-${theme}.png`),
      animations: "disabled",
    });
  }
}

async function failure(page: Page, title: string, id: string, details: string) {
  const cards = page.getByRole("region", { name: "Notifications", exact: true })
    .locator(".otk-toast");
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText(title);
  await cards.getByRole("button", { name: "Details", exact: true }).click();
  // In a modal, the surface owner portals the panel beside the toast stack.
  const diagnostic = page.getByText(id, { exact: true });
  await expect(diagnostic).toBeVisible();
  await expect(page.getByText(details, { exact: true })).toBeVisible();
  await cards.getByRole("button", { name: "Dismiss notification" }).click();
  await expect(cards).toHaveCount(0);
}

test("transport.providers-retain-rows-during-visible-refresh", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }) => {
  const rpc = await fixture(page);
  const panel = await settings(page, isolatedState.url);
  const first = await rpc.take("providers.list");
  await expect(panel.getByText("Loading providers...", { exact: true }))
    .toBeVisible();
  first.ok([{
    ...provider,
    connections: [{
      ...provider.connections[0],
      method: "oauth",
      label: provider.name,
      account: { email: "active@example.test", plan: "Pro" },
    }, {
      ...provider.connections[0],
      id: "saved-account",
      label: "Work account",
      method: "oauth",
      account: { email: "saved@example.test" },
    }],
  }]);
  const row = panel.getByRole("article", { name: provider.name });
  await expect(row.getByText("active@example.test (Pro)", { exact: true }))
    .toBeVisible();
  await expect(row.getByText("Work account", { exact: true })).toBeVisible();
  await expect(row.getByText("saved@example.test", { exact: true }))
    .toBeVisible();
  rpc.changed();
  const next = await rpc.take("providers.list");
  const progress = panel.getByText("Refreshing providers...", { exact: true });
  await expect(progress).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: provider.name }))
    .toBeVisible();
  next.ok([]);
  await expect(progress).toHaveCount(0);
  await expect(panel.getByText("No providers connected")).toBeVisible();
});

test("transport.providers-list-and-retry-failures-have-frame-details", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }) => {
  const rpc = await fixture(page);
  const panel = await settings(page, isolatedState.url);
  const first = await rpc.take("providers.list");
  first.fail("provider-list-id", "Initial inventory refused by the instance.");
  await failure(
    page,
    "Loading providers failed",
    "provider-list-id",
    "Initial inventory refused by the instance.",
  );
  await expect(panel.getByRole("alert")).toHaveCount(0);
  const retry = panel.getByRole("button", {
    name: "Refresh providers",
    exact: true,
  });
  await retry.click();
  const next = await rpc.take("providers.list");
  await expect(panel.getByText("Refreshing providers...", { exact: true }))
    .toBeVisible();
  next.fail("provider-retry-id", "Retried inventory refused by the instance.");
  await failure(
    page,
    "Loading providers failed",
    "provider-retry-id",
    "Retried inventory refused by the instance.",
  );
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(retry).toBeEnabled();
});

test("transport.provider-account-and-sign-in-failures-stay-out-of-forms", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }) => {
  const rpc = await fixture(page);
  const panel = await settings(page, isolatedState.url);
  (await rpc.take("providers.list")).ok([provider]);
  const actions = panel.getByRole("button", {
    name: `Provider actions for ${provider.name}`,
  });
  await actions.click();
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const rename = page.getByRole("dialog", { name: "Rename: Example account" });
  await rename.getByRole("button", { name: "Save name", exact: true }).click();
  (await rpc.take("providers.account")).fail(
    "provider-account-id",
    "Account store refused the name.",
  );
  await failure(
    page,
    "Updating account failed",
    "provider-account-id",
    "Account store refused the name.",
  );
  await expect(rename.getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await actions.click();
  await page.getByRole("menuitem", {
    name: "Connect another account",
    exact: true,
  }).click();
  const connect = page.getByRole("dialog", {
    name: `Connect ${provider.name}`,
  });
  await connect.getByLabel("API key", { exact: true }).fill("fixture-key");
  await connect.getByRole("button", { name: "Connect", exact: true }).click();
  (await rpc.take("providers.start")).fail(
    "provider-start-id",
    "This sign-in method was refused.",
  );
  await failure(
    page,
    "Connecting provider failed",
    "provider-start-id",
    "This sign-in method was refused.",
  );
  await expect(connect.getByRole("alert")).toHaveCount(0);
});

test("transport.provider-dialog-guards-unsaved-key-and-pending-remove", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }) => {
  const rpc = await fixture(page);
  const panel = await settings(page, isolatedState.url);
  (await rpc.take("providers.list")).ok([provider]);
  const actions = panel.getByRole("button", {
    name: `Provider actions for ${provider.name}`,
  });
  await actions.click();
  await page.getByRole("menuitem", {
    name: "Connect another account",
    exact: true,
  }).click();
  const connect = page.getByRole("dialog", {
    name: `Connect ${provider.name}`,
  });
  const key = connect.getByLabel("API key", { exact: true });
  await key.fill("fixture-unsaved-key");
  await page.mouse.click(1, 1);
  const review = connect.getByRole("group", {
    name: "Discard changes?",
    exact: true,
  });
  const keep = review.getByRole("button", {
    name: "Keep editing",
    exact: true,
  });
  await expect(keep).toBeFocused();
  await keep.click();
  await expect(key).toHaveValue("fixture-unsaved-key");
  expect(
    await page.evaluate(() =>
      [localStorage, sessionStorage].some((store) =>
        Object.values(store).some((value) =>
          value.includes("fixture-unsaved-key")
        )
      )
    ),
  ).toBe(false);
  await page.keyboard.press("Escape");
  await review.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(connect).toBeHidden();
  await actions.click();
  await page.getByRole("menuitem", { name: "Remove", exact: true }).click();
  const remove = page.getByRole("dialog", { name: "Remove: Example account" });
  await remove.getByRole("button", { name: "Remove account", exact: true })
    .click();
  const pending = await rpc.take("providers.account");
  for (const dismiss of ["outside", "escape", "close"]) {
    if (dismiss === "outside") await page.mouse.click(1, 1);
    else if (dismiss === "escape") await page.keyboard.press("Escape");
    else await remove.getByRole("button", { name: /^Close / }).click();
    await expect(remove).toBeVisible();
    await expect(remove.getByText("Working...", { exact: true })).toBeVisible();
  }
  pending.fail("held-remove", "Removal was refused.");
  await expect(remove.getByText("Working...", { exact: true })).toBeHidden();
  await page.mouse.click(1, 1);
  await expect(remove).toBeHidden();
});

test("transport.external-provider-keeps-reference-and-reports-source-state", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }) => {
  const rpc = await fixture(page);
  const panel = await settings(page, isolatedState.url);
  const external = {
    id: "claude-agent",
    name: "Claude Agent",
    methods: [{
      kind: "external",
      id: "claude-login",
      label: "Claude Code",
      source: {
        description: "Uses Claude Code's own sign-in in this container",
        state: "sign-in-needed",
        signIn: true,
      },
    }],
    connections: [{
      kind: "credential",
      id: "claude-reference",
      label: "Claude Code",
      method: "claude-login",
      needsAuth: true,
    }],
  };
  (await rpc.take("providers.list")).ok([external]);
  const row = panel.getByRole("article", { name: "Claude Agent" });
  await expect(row.getByText("Sign-in needed", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Add provider" }).click();
  await page.getByRole("option", { name: /Claude Agent/ }).click();
  const dialog = page.getByRole("dialog", { name: "Connect Claude Agent" });
  await expect(dialog.getByText(external.methods[0].source.description))
    .toBeVisible();
  await expect(dialog.getByText("Sign-in needed", { exact: true }))
    .toBeVisible();
  await expect(dialog.getByText("Connected", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Sign in", exact: true }))
    .toBeEnabled();
  rpc.changed();
  (await rpc.take("providers.list")).ok([{
    ...external,
    methods: [{
      ...external.methods[0],
      source: {
        ...external.methods[0].source,
        state: "signed-in",
        account: { email: "external@example.test", plan: "Pro" },
      },
    }],
    connections: [{ ...external.connections[0], needsAuth: false }],
  }]);
  await expect(dialog.getByText("Signed in", { exact: true })).toBeVisible();
  await expect(dialog.getByText("external@example.test (Pro)", { exact: true }))
    .toBeVisible();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(row.getByText("Connected", { exact: true })).toBeVisible();
});

test("transport.standalone-tool-sign-out-and-switch-wait-for-updated-status", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }) => {
  const rpc = await fixture(page, true);
  const panel = await settings(page, isolatedState.url);
  const signedIn: ExternalToolRow = {
    id: "fixture-tool",
    name: "Example CLI",
    source: {
      description: "Uses the CLI's own sign-in.",
      state: "signed-in",
      signIn: true,
      signOut: true,
      account: { email: "first@example.test" },
    },
  };
  const signedOut: ExternalToolRow = {
    ...signedIn,
    source: { ...signedIn.source, state: "signed-out", account: undefined },
  };
  (await rpc.take("providers.list")).ok([]);
  (await rpc.take("providers.tools")).ok([signedIn]);
  const row = panel.getByRole("article", { name: signedIn.name });
  await expect(row.getByText("first@example.test", { exact: true }))
    .toBeVisible();
  const actions = row.getByRole("button", {
    name: `Tool actions for ${signedIn.name}`,
  });
  const signIn = row.getByRole("button", { name: "Sign in", exact: true });

  await actions.click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  const confirm = page.getByRole("dialog", {
    name: `Sign out: ${signedIn.name}`,
  });
  await expect(
    confirm.getByText(/Your conversation history will not be deleted/),
  )
    .toBeVisible();
  await confirm.getByRole("button", { name: "Sign out", exact: true }).click();
  const logout = await rpc.take("providers.tool.signOut");
  expect(logout.params).toMatchObject({
    generation: "fixture-generation",
    toolID: signedIn.id,
  });
  await page.keyboard.press("Escape");
  await expect(confirm).toBeVisible();
  logout.ok(null);
  (await rpc.take("providers.list")).ok([]);
  (await rpc.take("providers.tools")).ok([signedOut]);
  await expect(confirm).toBeHidden();
  await expect(signIn).toBeVisible();
  await expect(row.getByText("first@example.test", { exact: true }))
    .toHaveCount(0);

  rpc.changed();
  (await rpc.take("providers.list")).ok([]);
  (await rpc.take("providers.tools")).ok([signedIn]);
  await actions.click();
  await page.getByRole("menuitem", { name: "Switch account", exact: true })
    .click();
  const switching = page.getByRole("dialog", {
    name: `Switch account: ${signedIn.name}`,
  });
  await switching.getByRole("button", { name: "Switch account", exact: true })
    .click();
  (await rpc.take("providers.tool.signOut")).ok(null);
  (await rpc.take("providers.list")).ok([]);
  const tools = await rpc.take("providers.tools");
  await expect(switching).toBeVisible();
  tools.ok([signedOut]);
  const login = await rpc.take("providers.start");
  expect(login.params).toMatchObject({ kind: "tool", toolID: signedIn.id });
  await expect(
    page.getByRole("dialog", { name: `Sign in to ${signedIn.name}` }),
  )
    .toBeVisible();
  login.ok(null);
  (await rpc.take("providers.list")).ok([]);
  (await rpc.take("providers.tools")).ok([{
    ...signedIn,
    source: { ...signedIn.source, account: { email: "second@example.test" } },
  }]);
  const dialog = page.getByRole("dialog", {
    name: `Sign in to ${signedIn.name}`,
  });
  await expect(dialog.getByText("Signed in", { exact: true })).toBeVisible();
  await expect(dialog.getByText("second@example.test", { exact: true }))
    .toBeVisible();
});

test(
  "transport.provider-backed-tool-offers-account-actions-in-settings-and-connect",
  {
    tag: ["@transport", "@isolated"],
  },
  async ({ isolatedState, page }) => {
    const rpc = await fixture(page);
    const method = {
      kind: "external" as const,
      id: "external-login",
      label: "Example CLI",
      source: {
        toolID: "fixture-tool",
        description: "Uses the CLI's own sign-in.",
        state: "signed-in" as const,
        signIn: true,
        signOut: true,
      },
    };
    const external: ProviderIntegration = {
      ...provider,
      methods: [method],
      connections: [{
        kind: "credential",
        id: "fixture-reference",
        label: "Saved reference",
        method: method.id,
        needsAuth: false,
      }],
    };
    const panel = await settings(page, isolatedState.url);
    (await rpc.take("providers.list")).ok([external]);
    const actions = panel.getByRole("button", {
      name: `Provider actions for ${external.name}`,
    });
    const connect = page.getByRole("dialog", {
      name: `Connect ${external.name}`,
    });
    await actions.click();
    await expect(page.getByRole("menuitem", { name: "Sign out", exact: true }))
      .toBeVisible();
    await page.getByRole("menuitem", { name: "Connect another account" })
      .click();
    await expect(
      connect.getByRole("button", { name: "Switch account", exact: true }),
    ).toBeVisible();
    await connect.getByRole("button", { name: "Sign out", exact: true })
      .click();
    const confirm = page.getByRole("dialog", {
      name: `Sign out: ${method.label}`,
    });
    await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(confirm).toBeHidden();

    await actions.click();
    await page.getByRole("menuitem", { name: "Switch account", exact: true })
      .click();
    const switching = page.getByRole("dialog", {
      name: `Switch account: ${method.label}`,
    });
    await switching.getByRole("button", { name: "Switch account", exact: true })
      .click();
    const logout = await rpc.take("providers.tool.signOut");
    expect(logout.params).toMatchObject({
      generation: "fixture-generation",
      toolID: method.source.toolID,
    });
    logout.ok(null);
    (await rpc.take("providers.list")).ok([{
      ...external,
      methods: [{
        ...method,
        source: { ...method.source, state: "signed-out" },
      }],
      connections: [{ ...external.connections[0], needsAuth: true }],
    }]);
    await expect(connect.getByRole("button", { name: "Sign in", exact: true }))
      .toBeVisible();
    await expect(connect.getByRole("button", { name: "Sign out", exact: true }))
      .toHaveCount(0);
    await connect.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(
      panel.getByRole("article", { name: external.name })
        .getByText("Sign-in needed", { exact: true }),
    ).toBeVisible();
  },
);

test("transport.sign-in-output-shares-link-menu", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }, info) => {
  const rpc = await fixture(page);
  const url =
    `${isolatedState.url}/api/health?continue=%2Fsettings&flow=fixture`;
  await signInOutput(page, url);
  const panel = await settings(page, isolatedState.url);
  const external = {
    id: "claude-agent",
    name: "Claude Agent",
    methods: [{
      kind: "external",
      id: "claude-login",
      label: "Claude Code",
      source: {
        description: "Uses Claude Code's own sign-in in this container",
        state: "sign-in-needed",
        signIn: true,
      },
    }],
    connections: [],
  };
  (await rpc.take("providers.list")).ok([external]);
  await panel.getByRole("button", { name: "Add provider" }).click();
  await page.getByRole("option", { name: /Claude Agent/ }).click();
  const dialog = page.getByRole("dialog", { name: "Connect Claude Agent" });
  await dialog.getByRole("button", { name: "Sign in", exact: true }).click();
  (await rpc.take("providers.start")).ok({
    id: "fixture-login",
    info: {
      kind: "terminal",
      terminal: { id: "fixture-pty", instance: "host", token: "fixture" },
    },
  });
  (await rpc.take("providers.status")).ok("pending");
  await clipboard(page);
  let unexpectedPopup = false;
  const watchPopup = () => {
    unexpectedPopup = true;
  };
  page.on("popup", watchPopup);
  await clickSignInLink(dialog);
  const menu = contextMenu(page);
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Open link in new tab",
    "Copy link address",
  ]);
  expect(unexpectedPopup).toBe(false);
  page.off("popup", watchPopup);
  await expect(dialog.getByRole("menu", { name: "Context menu" }))
    .toBeVisible();
  await info.attach("sign-in-link-menu", {
    body: await page.screenshot({ animations: "disabled", caret: "hide" }),
    contentType: "image/png",
  });
  await pick(page, "Copy link address");
  await copied(page, url);
  await openSignInLinkMenu(dialog);
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Open link in new tab",
    "Copy link address",
  ]);
  const popup = page.waitForEvent("popup");
  await pick(page, "Open link in new tab");
  const opened = await popup;
  await expect(opened).toHaveURL(url);
  await opened.close();
  await expect(dialog).toBeVisible();
});

test(
  "transport.oauth-remote-callback-paste-link-actions-and-resilient-polling",
  {
    tag: ["@transport", "@isolated"],
  },
  async ({ isolatedState, page }) => {
    const rpc = await fixture(page);
    const panel = await settings(page, isolatedState.url);
    const oauth = {
      id: "openai",
      name: "OpenAI",
      methods: [{ kind: "oauth", id: "browser", label: "Browser" }],
      connections: [],
    } satisfies ProviderIntegration;
    const authUrl = `${isolatedState.url}/api/health?redirect_uri=${
      encodeURIComponent("http://localhost:1455/auth/callback")
    }`;
    const pastedCallback =
      "http://localhost:1455/auth/callback?code=remote-code&state=remote-state";
    (await rpc.take("providers.list")).ok([oauth]);
    await panel.getByRole("button", { name: "Add provider" }).click();
    await page.getByRole("option", { name: /OpenAI/ }).click();
    const dialog = page.getByRole("dialog", { name: "Connect OpenAI" });
    await dialog.getByRole("button", { name: "Start sign-in", exact: true })
      .click();
    (await rpc.take("providers.start")).ok({
      id: "oauth-loopback",
      info: {
        kind: "oauth",
        url: authUrl,
        instructions:
          "Complete sign-in in your browser, or paste the callback URL below if you are signing in from another device.",
        mode: "auto",
        paste: true,
        expires: Date.now() + 60_000,
      },
    });

    // First status poll suffers a transient failure; dialog must stay open without cancelling.
    (await rpc.take("providers.status")).fail(
      "transient-status-poll",
      "Temporary connection interruption.",
    );
    await expect(dialog.getByRole("button", { name: "Copy link", exact: true }))
      .toBeVisible();
    const openLink = dialog.getByRole("link", {
      name: "Open in new tab",
      exact: true,
    });
    await expect(openLink).toBeVisible();
    await expect(openLink).toHaveAttribute("rel", "noopener noreferrer");
    const callbackInput = dialog.getByLabel("Callback URL", { exact: true });
    await expect(callbackInput).toBeVisible();

    if (process.env.OTK_OAUTH_REMOTE_SHOTS) {
      const output = process.env.OTK_OAUTH_REMOTE_SHOTS;
      for (
        const [label, theme] of [["dark", "otk-dark"], ["linen", "otk-light"]]
      ) {
        await isolatedState.product("prefs.set", {
          key: "theme",
          value: theme,
        });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: join(output, `oauth-remote-callback-${label}.png`),
          animations: "disabled",
        });
      }
      await isolatedState.product("prefs.set", {
        key: "theme",
        value: "otk-dark",
      });
    }

    await clipboard(page);
    await dialog.getByRole("button", { name: "Copy link", exact: true })
      .click();
    await copied(page, authUrl);

    const popup = page.waitForEvent("popup");
    await openLink.click();
    const opened = await popup;
    await expect(opened).toHaveURL(authUrl);
    await opened.close();

    await callbackInput.fill(pastedCallback);
    await dialog.getByRole("button", { name: "Complete sign-in", exact: true })
      .click();
    const complete = await rpc.take("providers.complete");
    expect(complete.params).toEqual({
      id: "oauth-loopback",
      code: pastedCallback,
    });
    complete.ok(null);

    // Next retried status poll completes sign-in (no providers.cancel occurred).
    (await rpc.take("providers.status")).ok("complete");
    await expect(dialog.getByText("Connected", { exact: true })).toBeVisible();
    await expect(page.locator(".otk-toast")).toHaveCount(0);
  },
);

test("transport.provider-mismatch-offers-one-other-sign-in-without-toasts", {
  tag: ["@transport", "@isolated"],
}, async ({ isolatedState, page }) => {
  const rpc = await fixture(page);
  const panel = await settings(page, isolatedState.url);
  const browser = { kind: "oauth", id: "browser", label: "Browser" } as const;
  const device = { kind: "oauth", id: "device", label: "Device code" } as const;
  const article = panel.getByRole("article", { name: provider.name });
  const connect = page.getByRole("dialog", {
    name: `Connect ${provider.name}`,
  });
  const toasts = page.locator(".otk-toast");
  const line = article.getByText(
    "Junior's model Fixture Sol isn't available with this sign-in",
    { exact: true },
  );
  const open = async () => {
    await article.getByRole("button", {
      name: `Provider actions for ${provider.name}`,
    }).click();
    await page.getByRole("menuitem", { name: "Connect another account" })
      .click();
  };
  const settle = async (method: string) => {
    await expect(connect.getByRole("button", { name: /Connection method/ }))
      .toHaveCount(0);
    await connect.getByRole("button", { name: "Start sign-in" }).click();
    const start = await rpc.take("providers.start");
    expect(start.params).toMatchObject({ methodID: method });
    start.ok({
      id: method,
      info: {
        kind: "oauth",
        url: "https://fixture.invalid",
        instructions: "Fixture sign-in",
        mode: "auto",
        expires: Date.now() + 10_000,
      },
    });
    (await rpc.take("providers.status")).ok("complete");
  };

  const prior = {
    ...provider.connections[0],
    kind: "credential",
    id: "prior-oauth-account",
    method: "oauth",
    account: { email: "prior@example.test" },
  } as const;
  const signedIn = {
    ...prior,
    id: "current-oauth-account",
    account: { email: "current@example.test" },
  };
  (await rpc.take("providers.list")).ok([{
    ...provider,
    methods: [browser],
    connections: [prior],
  }]);
  await expect(line).toHaveCount(0);
  await open();
  await settle("browser");
  const firstList = await rpc.take("providers.list");
  await expect(connect.getByText("Connected", { exact: true })).toBeVisible();
  await expect(connect.getByText("prior@example.test", { exact: true }))
    .toHaveCount(0);
  firstList.ok([{
    ...provider,
    methods: [browser],
    connections: [signedIn, prior],
    mismatch: { agent: "Junior", model: "Fixture Sol", method: device },
  }]);
  await expect(connect.getByText("current@example.test", { exact: true }))
    .toBeVisible();
  await connect.getByRole("button", { name: "Done" }).click();
  await expect(line).toHaveCount(1);
  await expect(line).toBeVisible();
  await expect(toasts).toHaveCount(0);
  const changeTheme = (theme: string) =>
    isolatedState.product("prefs.set", { key: "theme", value: theme });
  await captureSignInScene(page, article, "mismatch", changeTheme);
  const other = article.getByRole("button", { name: "Sign in the other way" });
  await expect(other).toHaveCount(1);
  await other.click();
  await settle("device");
  (await rpc.take("providers.list")).ok([{ ...provider, methods: [browser] }]);
  await connect.getByRole("button", { name: "Done" }).click();
  await expect(line).toHaveCount(0);
  await expect(other).toHaveCount(0);
  await expect(toasts).toHaveCount(0);
  await captureSignInScene(page, article, "compatible", changeTheme);
});

test(
  "transport.guided-external-signin-hides-terminal-toggles-and-submits-code",
  {
    tag: ["@transport", "@isolated"],
  },
  async ({ isolatedState, page }) => {
    const rpc = await fixture(page, true);
    const panel = await settings(page, isolatedState.url);
    const authUrl =
      `${isolatedState.url}/api/health?guided=fixture&state=fixture-1`;
    const externalMethod = {
      kind: "external" as const,
      id: "fixture-login",
      label: "Example CLI",
      source: {
        description: "Uses Example CLI's own sign-in in this container",
        state: "sign-in-needed" as const,
        toolID: "fixture-tool",
        signIn: true,
      },
    };
    const external: ProviderIntegration = {
      id: "fixture-agent",
      name: "Example Agent",
      methods: [externalMethod],
      connections: [{
        kind: "credential",
        id: "fixture-ref",
        label: "Example CLI",
        method: "fixture-login",
        needsAuth: true,
      }],
    };
    (await rpc.take("providers.list")).ok([external]);
    (await rpc.take("providers.tools")).ok([]);

    await panel.getByRole("button", { name: "Add provider" }).click();
    await page.getByRole("option", { name: /Example Agent/ }).click();
    const dialog = page.getByRole("dialog", { name: "Connect Example Agent" });
    await dialog.getByRole("button", { name: "Sign in", exact: true }).click();

    (await rpc.take("providers.start")).ok({
      id: "guided-attempt",
      info: {
        kind: "terminal",
        terminal: { id: "guided-pty-1", instance: "host", token: "tok-g1" },
        guided: true,
      },
    });

    // Starting state: spinner visible, terminal hidden by default.
    const terminalRegion = dialog.getByRole("region", {
      name: "Sign-in terminal",
    });
    await expect(dialog.getByText("Starting sign-in...", { exact: true }))
      .toBeVisible();
    await expect(terminalRegion).toHaveCount(0);

    // Transition to ready: LinkActions + masked code input, no raw URL text.
    (await rpc.take("providers.status")).ok("pending");
    (await rpc.take("providers.guided")).ok({
      kind: "ready",
      url: authUrl,
      inputKind: "code",
    });

    await expect(dialog.getByRole("button", { name: "Copy link", exact: true }))
      .toBeVisible();
    const openLink = dialog.getByRole("link", {
      name: "Open in new tab",
      exact: true,
    });
    await expect(openLink).toBeVisible();
    await expect(openLink).toHaveAttribute("rel", "noopener noreferrer");
    await expect(openLink).toHaveAttribute("href", authUrl);
    await expect(dialog.getByText(authUrl)).toHaveCount(0);

    const codeInput = dialog.getByLabel("Authorization code", { exact: true });
    await expect(codeInput).toBeVisible();
    await expect(codeInput).toHaveAttribute("type", "password");
    await expect(terminalRegion).toHaveCount(0);

    // Manual Show terminal / Hide terminal toggle.
    await dialog.getByRole("button", { name: "Show terminal", exact: true })
      .click();
    await expect(terminalRegion).toBeVisible();
    await dialog.getByRole("button", { name: "Hide terminal", exact: true })
      .click();
    await expect(terminalRegion).toHaveCount(0);

    // Submit code -> optimistic Completing sign-in spinner -> complete.
    await codeInput.fill("fixture-auth-code");
    await dialog.getByRole("button", { name: "Complete sign-in", exact: true })
      .click();
    const complete = await rpc.take("providers.complete");
    expect(complete.params).toEqual({
      id: "guided-attempt",
      code: "fixture-auth-code",
    });
    complete.ok(null);
    await expect(dialog.getByText("Completing sign-in...", { exact: true }))
      .toBeVisible();

    (await rpc.take("providers.status")).ok("complete");
    (await rpc.take("providers.list")).ok([{
      ...external,
      methods: [{
        ...externalMethod,
        source: { ...externalMethod.source, state: "signed-in" },
      }],
      connections: [{ ...external.connections[0], needsAuth: false }],
    }]);
    (await rpc.take("providers.tools")).ok([]);

    await expect(dialog.getByText("Signed in", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Done", exact: true }))
      .toBeVisible();
    await expect(terminalRegion).toHaveCount(0);
  },
);

test(
  "transport.guided-external-signin-auto-reveals-terminal-on-interactive-and-failure",
  {
    tag: ["@transport", "@isolated"],
  },
  async ({ isolatedState, page }) => {
    const rpc = await fixture(page, true);
    const panel = await settings(page, isolatedState.url);
    const tool: ExternalToolRow = {
      id: "fixture-cli",
      name: "Example CLI Tool",
      source: {
        description: "Uses the tool's private sign-in in this container.",
        state: "signed-out",
        signIn: true,
      },
    };
    (await rpc.take("providers.list")).ok([]);
    (await rpc.take("providers.tools")).ok([tool]);

    const row = panel.getByRole("article", { name: tool.name });
    await row.getByRole("button", { name: "Sign in", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: `Sign in to ${tool.name}`,
    });
    const terminalRegion = dialog.getByRole("region", {
      name: "Sign-in terminal",
    });

    // 1. Unexpected interactive output auto-reveals terminal and hides toggle.
    (await rpc.take("providers.start")).ok({
      id: "guided-tool-1",
      info: {
        kind: "terminal",
        terminal: { id: "guided-pty-2", instance: "host", token: "tok-g2" },
        guided: true,
      },
    });
    await expect(dialog.getByText("Starting sign-in...", { exact: true }))
      .toBeVisible();
    await expect(terminalRegion).toHaveCount(0);

    (await rpc.take("providers.status")).ok("pending");
    (await rpc.take("providers.guided")).ok({ kind: "interactive" });
    await expect(terminalRegion).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Show terminal", exact: true }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", { name: "Hide terminal", exact: true }),
    ).toHaveCount(0);

    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    (await rpc.take("providers.cancel")).ok(null);
    await expect(dialog).toBeHidden();

    // 2. Attempt failure auto-reveals terminal with Try again action.
    await row.getByRole("button", { name: "Sign in", exact: true }).click();
    (await rpc.take("providers.start")).ok({
      id: "guided-tool-2",
      info: {
        kind: "terminal",
        terminal: { id: "guided-pty-3", instance: "host", token: "tok-g3" },
        guided: true,
      },
    });
    await expect(terminalRegion).toHaveCount(0);
    (await rpc.take("providers.status")).ok("failed");
    (await rpc.take("providers.list")).ok([]);
    (await rpc.take("providers.tools")).ok([tool]);
    await expect(terminalRegion).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Try again", exact: true }),
    ).toBeVisible();
  },
);

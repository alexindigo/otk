// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  CommandHub,
  createDirectoryCatalogs,
  type DirectoryCatalogLease,
  effectiveSelection,
  emptyDraft,
} from "@otk/client";
import {
  type ComposerBindings as PromptContext,
  PromptRegistry,
} from "../registries/prompt.ts";
import { registerSlashPrompt } from "../features/prompt/slash.ts";
import {
  type CatalogPublication,
  type CommandOption,
  createCatalogCodecs,
} from "@otk/protocol";
const commandCatalog = (
  commands: CommandOption[],
  generation = "fixture",
  revision = 0,
): CatalogPublication => ({
  instance: "host",
  directory: "/p",
  generation,
  revision,
  paths: { style: "posix", separator: "/" },
  values: { commands: { state: "ready", revision, value: commands } },
});
const suppliedCatalog = (commands: CommandOption[]): DirectoryCatalogLease => {
  const catalog = commandCatalog(commands);
  const owner = createDirectoryCatalogs({
    watch: () => ({ result: Promise.resolve(catalog), release() {} }),
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    codecs: createCatalogCodecs(),
  });
  const lease = owner.acquire(catalog.directory);
  owner.receive({ t: "catalog.snapshot", catalog });
  return lease;
};
import {
  commandOptions,
  parseCommand,
} from "../components/prompt/autocomplete.ts";
const immediateMount =
  (owned: (() => void)[]) => (setup: () => void | (() => void)) => {
    const release = setup();
    if (release) owned.push(release);
  };
Deno.test("slash discovers commands only on demand, not on transcript updates", async () => {
  let availabilityReads = 0;
  const commands = new CommandHub();
  const prompt = new PromptRegistry(), releases: (() => void)[] = [];
  let publish = () => {};
  const directoryCatalog = {
    ...suppliedCatalog([]),
    subscribe(listener: () => void) {
      publish = listener;
      return () => {
        publish = () => {};
      };
    },
  };
  releases.push(commands.register({
    id: "transcript.action",
    title: "Transcript action",
    category: "Transcript",
    enabled: () => {
      availabilityReads++;
      return true;
    },
    run() {},
  }));
  registerSlashPrompt(prompt);
  const slash = prompt.create({
    commands,
    directoryCatalog,
    own: (release: () => void) => releases.push(release),
    mount: immediateMount(releases),
    active: () => true,
    supports: () => true,
    props: { connected: true },
  } as unknown as PromptContext)[0];
  try {
    await slash.source!.options({ start: 0, end: 1, query: "transcript" });
    const before = availabilityReads;
    // The shell publishes changed transcript action facts; a catalog refresh
    // can also notify the mounted adapter without changing its commands.
    commands.contextChanged();
    publish();
    assertEquals(availabilityReads, before);
  } finally {
    releases.forEach((release) => release());
  }
});
Deno.test("slash ranking gives trigger-inclusive name prefixes priority over description matches", () => {
  assertEquals(
    commandOptions([
      {
        name: "probe",
        description: "A project command",
        source: "server",
        aliases: [],
      },
      { name: "apro", description: "pro", source: "server", aliases: [] },
    ], "pro")[0].command?.name,
    "probe",
  );
});
Deno.test("command arguments retain first-line spacing and all subsequent lines; descriptions and aliases match", () => {
  assertEquals(parseCommand("/probe a  b\nsecond\nthird"), {
    command: "probe",
    arguments: "a  b\nsecond\nthird",
  });
  assertEquals(parseCommand("ordinary prompt"), undefined);
  assertEquals(
    commandOptions([{
      name: "probe",
      description: "Useful fixture",
      source: "server",
      aliases: ["canary"],
    }], "canary")[0].command?.name,
    "probe",
  );
  assertEquals(
    commandOptions([{
      name: "probe",
      description: "Useful fixture",
      source: "server",
      aliases: [],
    }], "Useful")[0].command?.name,
    "probe",
  );
});
Deno.test("registered slash aliases retain canonical native names and MCP source while invoking the owner ID", async () => {
  const commands = new CommandHub(),
    prompt = new PromptRegistry(),
    releases: (() => void)[] = [];
  const invoked: unknown[] = [];
  let active = true;
  const ctx = {
    commands,
    directoryCatalog: suppliedCatalog([{
      name: "probe",
      description: "Native probe",
      source: "mcp",
      aliases: ["shortcut"],
    }]),
    own: (release: () => void) => releases.push(release),
    mount: immediateMount(releases),
    active: () => active,
    supports: () => true,
    sessionID: () => "session",
    attachments: (parts: unknown[]) => Promise.resolve(parts),
    submit: async (action: Parameters<PromptContext["submit"]>[0]) => {
      await action(undefined, () => {}, "msg_fixture");
      return { kind: "committed", messageID: "msg_fixture" };
    },
    rpc: (method: string, params: Record<string, unknown>) => {
      if (method === "commands.list") {
        return Promise.resolve([{
          name: "probe",
          description: "Native probe",
          source: "mcp",
          aliases: ["shortcut"],
        }]);
      }
      invoked.push([
        params.command,
        params.arguments,
        params.parts,
        params.agent,
        params.model,
        params.variant,
      ]);
      return Promise.resolve();
    },
    props: {
      connected: true,
      value: { input: "", mode: "normal", chips: [] },
    },
    fail: (error: unknown) => {
      throw error;
    },
  } as unknown as PromptContext;
  registerSlashPrompt(prompt);
  const feature = prompt.create(ctx)[0];
  try {
    const options = await feature.source!.options({
      start: 0,
      end: 1,
      query: "shortcut",
    });
    assertEquals(options[0].command?.name, "probe");
    assertEquals(options[0].command?.source, "mcp");
    assertEquals(options[0].label, "/probe:mcp");
    await feature.submit!(
      {
        input: "/shortcut a\nsecond",
        mode: "normal",
        chips: [],
      },
      [{ kind: "text", text: "/shortcut a\nsecond" }],
      {
        agent: "review",
        model: { provider: "two", model: "chosen" },
        variant: "high",
      },
    );
    assertEquals(invoked, [["probe", "a\nsecond", [], "review", {
      provider: "two",
      model: "chosen",
    }, "high"]]);
  } finally {
    active = false;
    releases.forEach((release) => release());
  }
});
function catalogConsumer(load: () => Promise<CommandOption[]>) {
  const commands = new CommandHub(),
    prompt = new PromptRegistry(),
    releases: (() => void)[] = [];
  let active = true;
  let generation = 0, revision = 0;
  const errors: unknown[] = [];
  const demands: string[][] = [];
  const owner = createDirectoryCatalogs({
    codecs: createCatalogCodecs(),
    demand: (_directory, kinds) => {
      demands.push(kinds);
      return Promise.resolve();
    },
    diagnostic: (cause) => errors.push(cause),
    watch: () => {
      const at = String(++generation);
      return {
        result: load().then((commands) =>
          commandCatalog(commands, at, revision)
        ),
        release() {},
      };
    },
    refresh: async () => {
      const value = await load();
      owner.receive({
        t: "catalog.snapshot",
        catalog: commandCatalog(value, String(generation), ++revision),
      });
    },
  });
  const lease = owner.acquire("/p");
  const ctx = {
    commands,
    directoryCatalog: lease,
    own: (release: () => void) => releases.push(release),
    mount: immediateMount(releases),
    active: () => active,
    supports: () => true,
    sessionID: () => "session",
    rpc: load,
    props: {
      connected: true,
      value: { input: "", mode: "normal", chips: [] },
    },
    fail: (error: unknown) => {
      throw error;
    },
  } as unknown as PromptContext;
  registerSlashPrompt(prompt);
  return {
    commands,
    errors,
    demands,
    reconnect: () =>
      owner.receive({ t: "welcome" } as Parameters<typeof owner.receive>[0]),
    refresh: lease.refresh,
    ready: lease.ready,
    source: prompt.create(ctx)[0].source!,
    stop: () => {
      active = false;
      releases.forEach((release) => release());
      lease.release();
      owner.stop();
    },
  };
}
Deno.test("slash completion expresses command demand without refreshing inventories", async () => {
  const consumer = catalogConsumer(() =>
    Promise.resolve([{
      name: "probe",
      description: "Demanded command",
      source: "server",
      aliases: [],
    }])
  );
  try {
    await consumer.ready();
    assertEquals(consumer.demands, []);
    assertEquals(
      (await consumer.source.options({ start: 0, end: 1, query: "probe" }))[0]
        .label,
      "/probe",
    );
    for (let n = 0; n < 20; n++) await Promise.resolve();
    assertEquals(consumer.demands, [["commands"]]);
    await consumer.source.options({ start: 0, end: 2, query: "pr" });
    for (let n = 0; n < 20; n++) await Promise.resolve();
    assertEquals(consumer.demands, [["commands"]]);
  } finally {
    consumer.stop();
  }
});
Deno.test("registry retains unavailable commands while slash rendering waits for CM3", async () => {
  const consumer = catalogConsumer(() => Promise.resolve([]));
  let available = false;
  const release = consumer.commands.register({
    id: "consumer.available",
    title: "Available action",
    category: "Consumer",
    name: "available",
    enabled: () => available,
    run: () => {},
  });
  const token = { start: 0, end: 1, query: "available" };
  try {
    assertEquals(
      consumer.commands.list().some((row) =>
        row.cmd.id === "consumer.available" && !row.availability.available
      ),
      true,
    );
    assertEquals(await consumer.source.options(token), []);
    available = true;
    assertEquals(
      (await consumer.source.options(token)).map((option) =>
        option.command?.name
      ),
      ["available"],
    );
    available = false;
    assertEquals(await consumer.source.options(token), []);
  } finally {
    release();
    consumer.stop();
  }
});
Deno.test("slash shows known fuzzy matches until a published exact spelling owns the query", async () => {
  const catalog = Promise.withResolvers<CommandOption[]>();
  const consumer = catalogConsumer(() => catalog.promise);
  const release = consumer.commands.register({
    id: "consumer.preview",
    name: "preview",
    title: "Preview a report",
    category: "Consumer",
    run: () => {},
  });
  const options = async (query: string) =>
    (await consumer.source.options({ start: 0, end: query.length + 1, query }))
      .map((option) => option.label);
  try {
    assertEquals(await options("report"), ["/preview"]);
    catalog.resolve([
      {
        name: "report",
        source: "builtin",
        aliases: [],
        unavailable: "No report support",
      },
      {
        name: "one",
        description: "Preview alternative",
        source: "server",
        aliases: ["shared"],
      },
      { name: "two", source: "server", aliases: ["shared"] },
    ]);
    await consumer.ready();
    assertEquals(await options("report"), []);
    assertEquals(await options("repor"), ["/preview"]);
    assertEquals(await options("preview"), ["/preview"]);
    assertEquals(await options("shared"), []);
  } finally {
    release();
    consumer.stop();
  }
});
Deno.test("slash catalog owns response generations and updates changed native metadata without stale aliases", async () => {
  const pending: ((value: CommandOption[]) => void)[] = [];
  const consumer = catalogConsumer(() =>
    new Promise((resolve) => pending.push(resolve))
  );
  try {
    const old = consumer.source.options({ start: 0, end: 1, query: "probe" });
    assertEquals(pending.length, 1, "Typing never acquires another catalog");
    consumer.reconnect();
    const current = consumer.source.options({
      start: 0,
      end: 1,
      query: "probe",
    });
    assertEquals(pending.length, 2);
    pending[1]([{
      name: "probe",
      description: "Latest",
      source: "mcp",
      aliases: ["latest-alias"],
    }]);
    await consumer.ready();
    await current;
    pending[0]([{
      name: "probe",
      description: "Old",
      source: "server",
      aliases: ["old-alias"],
    }]);
    await old;
    assertEquals(consumer.commands.resolveSlash("old-alias"), undefined);
    assertEquals(
      consumer.commands.resolveSlash("latest-alias"),
      "server.command:probe",
    );
    assertEquals(
      consumer.commands.metadata("server.command:probe")?.title,
      "Latest",
    );
    const changed = consumer.refresh();
    await Promise.resolve();
    pending[2]([{
      name: "probe",
      description: "Changed",
      source: "server",
      aliases: ["changed-alias"],
    }]);
    await changed;
    assertEquals(consumer.commands.resolveSlash("latest-alias"), undefined);
    assertEquals(
      consumer.commands.resolveSlash("changed-alias"),
      "server.command:probe",
    );
    assertEquals(
      consumer.commands.metadata("server.command:probe")?.title,
      "Changed",
    );
  } finally {
    consumer.stop();
  }
  assertEquals(consumer.commands.list(), []);
});
Deno.test("superseded slash catalog failures do not reach the current command or error consumer", async () => {
  const pending: {
    resolve(value: CommandOption[]): void;
    reject(error: Error): void;
  }[] = [];
  const consumer = catalogConsumer(() =>
    new Promise((resolve, reject) => pending.push({ resolve, reject }))
  );
  try {
    const old = consumer.source.options({ start: 0, end: 1, query: "probe" });
    consumer.reconnect();
    const current = consumer.source.options({
      start: 0,
      end: 1,
      query: "probe",
    });
    pending[1].resolve([{ name: "probe", source: "server", aliases: [] }]);
    await consumer.ready();
    await current;
    pending[0].reject(new Error("Superseded lookup"));
    await old;
    assertEquals(
      consumer.commands.resolveSlash("probe"),
      "server.command:probe",
    );
    assertEquals(consumer.errors, []);
  } finally {
    consumer.stop();
  }
});

Deno.test("palette native slash waits for composer readiness and sends the current projected selection", async () => {
  const commands = new CommandHub(),
    prompt = new PromptRegistry(),
    releases: (() => void)[] = [];
  let draft = { ...emptyDraft(), agent: "review" }, finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const received: unknown[] = [];
  const model = { provider: "ready", model: "chosen" };
  const ctx = {
    commands,
    directoryCatalog: suppliedCatalog([{
      name: "probe",
      source: "server",
      aliases: [],
    }]),
    own: (release: () => void) => releases.push(release),
    mount: immediateMount(releases),
    active: () => true,
    supports: () => true,
    sessionID: () => "session",
    attachments: (parts: unknown[]) => Promise.resolve(parts),
    submit: async (action: Parameters<PromptContext["submit"]>[0]) => {
      await action(undefined, () => {}, "msg_fixture");
      return { kind: "committed", messageID: "msg_fixture" };
    },
    ready: () => pending,
    change: (change: (value: typeof draft) => typeof draft) => change(draft),
    nextSelection: () =>
      effectiveSelection(draft, {
        agents: [],
        catalog: {
          defaultState: "unknown",
          providers: [{
            id: "ready",
            name: "Ready",
            models: [{
              id: "chosen",
              name: "Chosen",
              status: "active",
              variants: ["high"],
              free: false,
            }],
          }],
        },
      }),
    rpc: (method: string, params: unknown) =>
      method === "commands.list"
        ? Promise.resolve([{ name: "probe", source: "server", aliases: [] }])
        : (received.push(params), Promise.resolve()),
    props: { connected: true, value: draft },
    fail: (error: unknown) => {
      throw error;
    },
  } as unknown as PromptContext;
  registerSlashPrompt(prompt);
  try {
    await prompt.create(ctx)[0].source!.options({
      start: 0,
      end: 1,
      query: "probe",
    });
    const sent = commands.run("server.command:probe");
    await Promise.resolve();
    assertEquals(received, []);
    draft = { ...draft, model, variant: "high" } as typeof draft;
    finish();
    await sent;
    assertEquals(received, [{
      sessionID: "session",
      messageID: "msg_fixture",
      command: "probe",
      arguments: "",
      agent: "review",
      model,
      variant: "high",
      parts: [],
    }]);
  } finally {
    releases.forEach((release) => release());
  }
});

Deno.test("overlapping prompt construction defers command ownership until the previous mount releases", async () => {
  const commands = new CommandHub(), prompt = new PromptRegistry();
  registerSlashPrompt(prompt);
  const received: string[] = [];
  const instance = (sessionID: string) => {
    const owned: (() => void)[] = [],
      mounts: (() => void | (() => void))[] = [];
    const ctx = {
      commands,
      directoryCatalog: suppliedCatalog([{
        name: "probe",
        source: "server",
        aliases: [],
      }]),
      own: (release: () => void) => owned.push(release),
      mount: (setup: () => void | (() => void)) => mounts.push(setup),
      active: () => true,
      supports: () => true,
      sessionID: () => sessionID,
      attachments: (parts: unknown[]) => Promise.resolve(parts),
      submit: async (action: Parameters<PromptContext["submit"]>[0]) => {
        await action(undefined, () => {}, "msg_fixture");
        return { kind: "committed", messageID: "msg_fixture" };
      },
      rpc: () => {
        received.push(sessionID);
        return Promise.resolve();
      },
      props: { connected: true },
    } as unknown as PromptContext;
    prompt.create(ctx);
    return {
      start() {
        for (const setup of mounts) {
          const release = setup();
          if (release) owned.push(release);
        }
      },
      stop() {
        for (const release of owned) release();
      },
    };
  };
  const first = instance("first");
  first.start();
  const second = instance("second"); // Render overlaps before the first cleanup.
  first.stop();
  second.start();
  try {
    await commands.run("server.command:probe", { selection: {} });
    assertEquals(received, ["second"]);
  } finally {
    second.stop();
  }
  assertEquals(commands.list(), []);
});

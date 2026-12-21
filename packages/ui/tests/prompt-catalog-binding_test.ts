// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import {
  CommandHub,
  createDirectoryCatalogs,
  createModelCatalog,
  type DirectoryCatalogLease,
  emptyDraft,
  type FrecencyCatalogLease,
} from "@otk/client";
import {
  type CatalogPublication,
  createCatalogCodecs,
  DEFAULT_PREFS,
} from "@otk/protocol";
import {
  createMemo,
  createRoot,
  createSignal,
  flush,
  onCleanup,
  onSettled,
} from "solid-js";
import { bindComposerSelection } from "../features/prompt/catalog.ts";
import { registerMentionsPrompt } from "../features/prompt/mentions.ts";
import { bindSkillCatalog } from "../features/prompt/skill-catalog.ts";
import { registerSlashPrompt } from "../features/prompt/slash.ts";
import {
  type ComposerBindings,
  mergePromptPorts,
  PromptRegistry,
} from "../registries/prompt.ts";

function verifyPortMerging() {
  let reads = 0, current = "first";
  const base = {
    get directoryCatalog() {
      reads++;
      return current;
    },
    get props() {
      throw new Error("The replaced prop should never be read");
    },
  };
  const ports = mergePromptPorts(base, { props: { connected: true } });
  assertEquals(reads, 0);
  assertEquals(ports.directoryCatalog, "first");
  current = "second";
  assertEquals(ports.directoryCatalog, "second");
  assertEquals(reads, 2);
  assertEquals(ports.props, { connected: true });
  assertEquals(mergePromptPorts(undefined, { label: "draft" }).label, "draft");
}

function promptDirectory(name: string) {
  const publication = {
    directory: `/${name}`,
    instance: "instance",
    generation: name,
    revision: 0,
    paths: { style: "posix", separator: "/" },
    values: {
      models: { state: "digesting", revision: 0 },
      skills: { state: "digesting", revision: 0 },
      commands: { state: "digesting", revision: 0 },
    },
  } satisfies CatalogPublication;
  const owner = createDirectoryCatalogs({
    codecs: createCatalogCodecs(),
    watch: () => ({ result: Promise.resolve(publication), release() {} }),
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
  });
  const lease = owner.acquire(publication.directory);
  let subscribed = 0, retained = 0;
  return {
    lease: {
      ...lease,
      subscribe(listener) {
        subscribed++;
        const stop = lease.subscribe(listener);
        return () => {
          subscribed--;
          stop();
        };
      },
      retainFiles() {
        retained++;
        const release = lease.retainFiles!();
        return () => {
          retained--;
          release();
        };
      },
    } satisfies DirectoryCatalogLease,
    subscribed: () => subscribed,
    retained: () => retained,
    async publish() {
      await Promise.resolve();
      owner.receive({
        t: "catalog.snapshot",
        catalog: {
          ...publication,
          revision: 1,
          values: {
            skills: {
              state: "ready",
              revision: 1,
              value: [{ name: `${name}-skill`, description: "Fixture skill" }],
            },
            commands: {
              state: "ready",
              revision: 1,
              value: [{
                name: `${name}-command`,
                aliases: [],
                source: "server",
              }],
            },
            models: {
              state: "ready",
              revision: 1,
              value: {
                providers: [{
                  id: "provider",
                  name: "Provider",
                  models: [{
                    id: "model",
                    name: name,
                    status: "active",
                    free: false,
                    variants: [],
                  }],
                }],
                defaultState: "unknown",
              },
            },
            files: {
              state: "ready",
              revision: 1,
              value: [{
                path: `${name}.txt`,
                canonicalPath: `/${name}/${name}.txt`,
                directory: false,
              }],
            },
          },
        },
      });
    },
    dispose() {
      lease.release();
      owner.stop();
    },
  };
}

async function verifyPromptCatalogBinding() {
  const first = promptDirectory("first");
  const second = promptDirectory("second");
  const modelCatalog = createModelCatalog({
    connection: () => ({ key: 1, connected: false, available: false }),
    load: () => Promise.resolve({ providers: [], defaultState: "unknown" }),
  });
  const frecency: FrecencyCatalogLease = {
    revision: 12,
    entries: [],
    scores: new Map(),
    subscribe: () => () => {},
    ready: () => Promise.resolve(),
    release() {},
  };
  const commands = new CommandHub();
  const registry = new PromptRegistry();
  registerSlashPrompt(registry);
  registerMentionsPrompt(registry);
  const fixture = createRoot((dispose) => {
    const [directoryCatalog, setDirectory] = createSignal<
      DirectoryCatalogLease
    >();
    const [activeDirectoryCatalog, setActiveDirectory] = createSignal<
      DirectoryCatalogLease
    >();
    const [model, setModel] = createSignal<typeof modelCatalog>();
    const [recent, setFrecency] = createSignal<FrecencyCatalogLease>();
    let readModel!: () => typeof modelCatalog | undefined;
    let skills!: ReturnType<typeof bindSkillCatalog>;
    registry.register({
      id: "skills-catalog-probe",
      ports: ["activeDirectoryCatalog", "directoryCatalog", "mount"],
      create(ctx) {
        skills = bindSkillCatalog(ctx);
        return {};
      },
    });
    registry.register({
      id: "model-port-probe",
      ports: ["modelCatalog"],
      create(ctx) {
        readModel = () => ctx.modelCatalog;
        return {};
      },
    });
    const ctx = mergePromptPorts({
      get directoryCatalog() {
        return directoryCatalog();
      },
      activeDirectoryCatalog,
      get modelCatalog() {
        return model();
      },
      get frecencyCatalog() {
        return recent();
      },
    }, {
      props: {
        value: emptyDraft(),
        connected: true,
        context: { model: { provider: "provider", model: "model" } },
      },
      commands,
      own: onCleanup,
      mount: (setup: () => void | (() => void)) => onSettled(setup),
      active: () => true,
      change: emptyDraft,
      supports: () => true,
      sessionID: () => "session",
      rpc: () => new Promise(() => {}),
      prefs: () => DEFAULT_PREFS,
      fail: (error: unknown) => {
        throw error;
      },
    }) as unknown as ComposerBindings;
    const [slash, mentions] = registry.create(ctx);
    const composer = bindComposerSelection(ctx);
    const skillPicker = createMemo(() => ({
      loading: skills.loading(),
      choices: skills.choices().map((skill) => skill.name),
    }));
    const visibleModel = createMemo(() => ({
      name: composer.selection().model.name,
      phase: composer.state.models.tag,
      picker: composer.modelPicker().tag,
    }));
    return {
      dispose,
      setDirectory,
      setActiveDirectory,
      setModel,
      setFrecency,
      readModel,
      slash: slash.source!,
      mentions: mentions.source!,
      skillPicker,
      visibleModel,
    };
  });
  const token = { start: 0, end: 1, query: "" };
  const releaseMention = fixture.mentions.retain!();
  try {
    flush();
    assertEquals(fixture.visibleModel(), {
      name: "model",
      phase: "first-loading",
      picker: "status",
    });
    assertEquals(fixture.skillPicker(), { loading: true, choices: [] });
    assertEquals(await fixture.mentions.options(token), []);
    assertEquals(first.retained(), 0);
    fixture.setModel(modelCatalog);
    fixture.setFrecency(frecency);
    fixture.setDirectory(first.lease);
    flush();
    assertEquals(
      first.subscribed(),
      2,
      "skills and slash subscribe on late bind",
    );
    assertStrictEquals(fixture.readModel(), modelCatalog);
    await first.lease.ready();
    assertEquals(fixture.mentions.revision!(), [true, 0, 12]);
    await first.publish();
    flush();
    assertEquals(fixture.visibleModel(), {
      name: "first",
      phase: "ready",
      picker: "choices",
    });
    assertEquals(fixture.skillPicker(), {
      loading: false,
      choices: ["first-skill"],
    });
    assertEquals(
      (await fixture.mentions.options(token)).map((row) => row.label),
      [
        "first.txt",
      ],
    );
    assertEquals(first.retained(), 1);
    assertEquals(fixture.mentions.revision!(), [true, 1, 12]);
    assertEquals(
      (await fixture.slash.options(token)).map((row) => row.command?.name),
      ["first-command"],
    );

    fixture.setActiveDirectory(second.lease);
    fixture.setFrecency({ ...frecency, revision: 13 });
    flush();
    assertEquals(first.subscribed(), 0);
    assertEquals(second.subscribed(), 2);
    assertEquals(fixture.skillPicker(), { loading: true, choices: [] });
    await second.publish();
    flush();
    assertEquals(fixture.visibleModel(), {
      name: "second",
      phase: "ready",
      picker: "choices",
    });
    assertEquals(fixture.skillPicker(), {
      loading: false,
      choices: ["second-skill"],
    });
    assertEquals(
      (await fixture.mentions.options(token)).map((row) => row.label),
      [
        "second.txt",
      ],
    );
    assertEquals(first.retained(), 0);
    assertEquals(second.retained(), 1);
    assertEquals(fixture.mentions.revision!(), [true, 1, 13]);
    assertEquals(
      (await fixture.slash.options(token)).map((row) => row.command?.name),
      ["second-command"],
    );
  } finally {
    releaseMention?.();
    fixture.dispose();
    first.dispose();
    second.dispose();
    modelCatalog.dispose();
  }
  assertEquals(second.subscribed(), 0);
  assertEquals(second.retained(), 0);
}

if (import.meta.main) {
  await verifyPromptCatalogBinding();
} else {
  Deno.test(
    "merging prompt ports keeps getters lazy and lets extensions override them",
    verifyPortMerging,
  );
  Deno.test("prompt registry consumers follow live catalog getters and release the replaced lease", async () => {
    // The default Deno export is SSR; this also checks client render purity.
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser,development",
        import.meta.filename!,
      ],
      stdout: "inherit",
      stderr: "inherit",
    }).output();
    assertEquals(result.code, 0);
  });
}

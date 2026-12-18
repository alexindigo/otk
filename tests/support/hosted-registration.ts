// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  Context,
  EnvironmentView,
  InstanceID,
  Registration,
  ReportPort,
} from "@otk/contract";
import {
  type DigestPort,
  type ExternalToolRegistration,
  ExternalToolSignIns,
  type TranscriptIngress,
} from "@otk/harness";
import { hostedAdmission } from "../../core/reports/admission.ts";
import {
  type ContractHostOptions,
  hostContractAdapter,
} from "../../core/reports/host.ts";
import { withTestIndex } from "./transcript-publication.ts";

type HostedRegistration<Native extends Adapter> =
  & Omit<Registration, "create">
  & {
    create(context: Context): Native;
  };

/** Run a fixture through the same registration and host as production. */
export function hostedFixture<
  Settings extends {
    messages: NonNullable<ContractHostOptions["bridgeDeps"]["recoveryPolicy"]>;
  },
  Tail extends unknown[],
  Native extends Adapter,
>(
  registration: (
    settings: Settings & { toolSignIns?: ExternalToolSignIns },
    ...dependencies: Tail
  ) => HostedRegistration<Native>,
  settings: NoInfer<Settings>,
  options: {
    environment?: ContractHostOptions["environment"];
    nativeDbPath?: string;
    externalTools?: readonly ExternalToolRegistration[];
    digest?: DigestPort & ContractHostOptions["digest"];
    ownDigest?: boolean;
    admission?: Context["admission"];
    adapterStorage?(): Context["storage"] & object;
    diagnostic?: (value: unknown) => void;
  },
  publication: TranscriptIngress,
  ...dependencies: NoInfer<Tail>
) {
  const nativeDbPath = options.nativeDbPath;
  const defaultEnvironment: EnvironmentView = {
    id: "test",
    epoch: 1,
    facets: nativeDbPath
      ? {
        files: {
          async local({ path }, call) {
            call.signal.throwIfAborted();
            if (path !== nativeDbPath || !(await Deno.lstat(path)).isFile) {
              throw new Error("Fixture native database is not a local file");
            }
            call.signal.throwIfAborted();
            return { path };
          },
          shared: () => Promise.resolve({}),
        },
      }
      : {},
  };
  const environment = options.environment ?? defaultEnvironment;
  const digest = options.digest;
  let port: ReportPort | undefined;
  const tools = options.externalTools && new ExternalToolSignIns(
    options.externalTools,
    () =>
      typeof environment === "function"
        ? environment()?.epoch
        : environment.epoch,
    () => port?.status({ changed: ["providers"] }),
  );
  const declared = registration(
    { ...settings, toolSignIns: tools },
    ...dependencies,
  );
  let native: Native | undefined;
  const host = hostContractAdapter({
    registration: declared,
    environment,
    settings: {},
    publication,
    externalTools: tools,
    digest,
    startDigest: options.ownDigest ? digest?.start.bind(digest) : undefined,
    adapterStorage: options.adapterStorage,
    adapter(report, ports) {
      port = report;
      return native = declared.create({
        instanceID: "test" as InstanceID,
        report,
        get storage() {
          return ports.storage;
        },
        get catalogSnapshots() {
          return ports.catalogSnapshots;
        },
        admission: options.admission ??
          (digest?.admission
            ? hostedAdmission(digest.admission.bind(digest))
            : undefined),
        log() {},
      });
    },
    bridgeDeps: {
      recoveryPolicy: settings.messages,
      now: Date.now,
      diagnostic: options.diagnostic ?? (() => {}),
    },
  });
  const start = host.core.start.bind(host.core);
  host.core.start = (sink) => start(withTestIndex(sink));
  if (options.ownDigest && digest) {
    const stop = host.core.stop.bind(host.core);
    host.core.stop = async function stopFixture() {
      try {
        await stop();
      } finally {
        await digest.stop();
      }
    };
  }
  if (!native) throw new Error("Contract host did not construct the adapter");
  return Object.assign(host, { native: native as Native });
}

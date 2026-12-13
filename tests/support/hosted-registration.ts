// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  Context,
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
    externalTools?: readonly ExternalToolRegistration[];
    digest?: DigestPort;
    adapterStorage?(): Context["storage"] & object;
    diagnostic?: (value: unknown) => void;
  },
  publication: TranscriptIngress,
  ...dependencies: NoInfer<Tail>
) {
  const environment = options.environment ??
    { id: "test", epoch: 1, facets: {} };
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
        admission: digest?.admission
          ? hostedAdmission(digest.admission.bind(digest))
          : undefined,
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
  if (!native) throw new Error("Contract host did not construct the adapter");
  return Object.assign(host, { native: native as Native });
}

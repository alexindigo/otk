// SPDX-License-Identifier: LGPL-3.0-only
import {
  CatalogSnapshots,
  Checkouts,
  Finishes,
  Frecency,
  HeldTranscripts,
  PermissionStore,
  pluginCatalogWriteRegistry,
  PluginStore,
  Prefs,
  programsMigrations,
  ProjectOrderStore,
  Projects,
  ProjectTemplates,
  PromptLedgerStore,
  ProviderSignIns,
  Requests,
  requestWriteRegistry,
  runWriterWorker,
  SavedBranches,
  Seen,
  SessionDirectory,
  SessionOwners,
  SigningStore,
  Tasks,
  type WriterRegistry,
  writeStartupHistory,
} from "@otk/store";
import { writeProjectOrderAdmission } from "../features/project-order-admission.ts";
import { opencodeV1SessionID } from "@otk/harness-opencode-v1";
import { opencodeV2SessionID } from "@otk/harness-opencode-v2-server";
import { sessionReferenceUpgradeRegistry } from "../features/session-reference-commands.ts";
import { frecencyOptions } from "../features/frecency.ts";
import { prefsOptions } from "../features/prefs.ts";
import { initializeLayoutEpoch } from "../features/layout-commits.ts";
import { mergeProjectSigningPolicy } from "../features/project-policy-merge.ts";
import { createProgramWriter } from "../features/programs.ts";
import type {
  ApplicationWrite,
  ApplicationWriterConfig,
  ProjectOrderChanges,
} from "./durable-commands.ts";
import { applicationMigrations } from "./migrations.ts";
import { preferenceCompletionRegistry } from "./preference-commands.ts";
import { layoutCompletionRegistry } from "./layout-commands.ts";
import { inboxCompletionRegistry } from "./inbox-commands.ts";
import { inboxObserverRegistry } from "./inbox-observer-commands.ts";
import { heldTranscriptRegistry } from "./held-transcript-commands.ts";
import { approvalWriteRegistry } from "../features/approval-writes.ts";
import {
  projectMetadataRegistry,
  projectMoveCompletionRegistry,
  projectTemplateCompletionRegistry,
} from "./project-metadata-commands.ts";
import { savedBranchReceipts } from "../features/saved-branches.ts";
import { savedBranchWriteRegistry } from "./saved-branch-commands.ts";
import {
  signingCompletionRegistry,
  signingTransportRegistry,
} from "./signing-commands.ts";
import { promptWriteRegistry } from "../features/prompt-ledger/writes.ts";

import { createdSessionCompletionRegistry } from "../features/created-session-commands.ts";

runWriterWorker<ApplicationWrite, ApplicationWriterConfig>({
  migrations: function writerMigrations({ mode }) {
    return mode === "startup-program-policy"
      ? [programsMigrations]
      : applicationMigrations;
  },
  registry(
    db,
    { mode, layoutEpoch, referenceAuthority },
  ): WriterRegistry<ApplicationWrite> {
    // Startup policy only migrates programs, then reads through the WAL reader.
    // The worker rejects commands absent from the registry.
    if (mode === "startup-program-policy") {
      return {} as WriterRegistry<ApplicationWrite>;
    }
    const checkouts = new Checkouts(db);
    const owners = new SessionOwners(db);
    const directory = new SessionDirectory(db);
    const providerSignIns = new ProviderSignIns(db);
    const finishes = new Finishes(db);
    const requests = new Requests(db);
    const signing = new SigningStore(db);
    const programs = createProgramWriter(
      db,
      new ProjectOrderStore(db),
      signing,
      requests,
      checkouts,
    );
    const seen = new Seen(db);
    const tasks = new Tasks(db);
    const projects = new Projects(db);
    const prefs = new Prefs(db, prefsOptions);
    initializeLayoutEpoch(prefs, layoutEpoch);
    return {
      "providerSignIns.record": function recordConfirmedSignIn(input, tx) {
        providerSignIns.record(
          input.instance,
          input.provider,
          input.method,
          tx,
        );
        return undefined;
      },
      "sessionDirectory.missing": function recordNativeMissing(key, tx) {
        directory.missing(key, tx);
        return directory.verdict(key);
      },
      "sessionDirectory.found": function recordNativeFound(key, tx) {
        directory.found(key, tx);
        return directory.verdict(key);
      },
      "seen.upgradeOpened": function upgradeOpened({ user }, tx) {
        seen.upgradeOpened(
          user,
          () => tasks.list().flatMap((task) => task.sessions),
          tx,
        );
        return undefined;
      },
      "signing.installation": function establishSigningIdentity(_input, tx) {
        return signing.installation(tx);
      },
      "sessionOwners.claim": function claimSessionWitness(
        { instance, ids, firstSeen },
        tx,
      ) {
        const claimed = [...new Set(ids)].filter((id) =>
          owners.get(id) === undefined
        );
        const conflict = owners.claim(instance, ids, firstSeen, tx);
        return conflict ? { claimed: [], conflict } : { claimed };
      },
      "sessionOwners.recordPlacement": function recordSessionPlacement(
        { sessionID, instance, placement },
        tx,
      ) {
        owners.recordPlacement(sessionID, instance, placement, tx);
        return owners.get(sessionID) === instance
          ? owners.placement(sessionID)
          : undefined;
      },
      ...requestWriteRegistry(requests),
      ...sessionReferenceUpgradeRegistry(db, {
        v1: opencodeV1SessionID.legacy,
        v2: {
          source(value) {
            try {
              return opencodeV1SessionID.decode(value);
            } catch {
              return undefined;
            }
          },
          target: opencodeV2SessionID.encode,
        },
      }, referenceAuthority),
      ...pluginCatalogWriteRegistry(
        new PluginStore(db),
        new CatalogSnapshots(db),
      ),
      ...preferenceCompletionRegistry(
        prefs,
        new Frecency(db, frecencyOptions),
        requests,
      ),
      ...layoutCompletionRegistry(prefs, requests),
      ...inboxCompletionRegistry(tasks, seen, requests),
      ...inboxObserverRegistry(projects, tasks, seen, finishes, requests),
      ...createdSessionCompletionRegistry(tasks, seen, projects, requests),
      ...heldTranscriptRegistry(new HeldTranscripts(db, directory), requests),
      ...approvalWriteRegistry(new PermissionStore(db), requests),
      ...programs.registry,
      ...signingCompletionRegistry(
        signing,
        requests,
        programs.signingScopes,
        new ProjectOrderStore(db),
      ),
      ...signingTransportRegistry(signing),
      ...projectMetadataRegistry(projects, requests),
      ...projectMoveCompletionRegistry(new ProjectOrderStore(db), requests),
      ...projectTemplateCompletionRegistry(new ProjectTemplates(db), requests),
      ...savedBranchWriteRegistry(
        new SavedBranches(db),
        requests,
        savedBranchReceipts,
      ),
      ...promptWriteRegistry(new PromptLedgerStore(db), requests),
      checkoutSeed(command, tx) {
        checkouts.save(
          command.records,
          command.authority,
          command.remotes,
          command.anchors,
          command.departures,
          tx,
        );
        return undefined;
      },
      projectOrderAdmission(command, tx) {
        const checkout = command.checkout;
        if (checkout) {
          checkouts.save(
            checkout.records,
            checkout.authority,
            checkout.remotes,
            checkout.anchors,
            checkout.departures,
            tx,
          );
        }
        const changes: Omit<ProjectOrderChanges, "programChanges"> = {
          execution: [],
          signing: [],
        };
        const order = new ProjectOrderStore(
          db,
          function transferProjectPolicies(_user, retired, survivor, scope) {
            const execution = programs.mergeExecution(
              retired,
              survivor,
              scope,
            );
            const conflict = mergeProjectSigningPolicy(
              signing,
              retired,
              survivor,
              scope,
            );
            if (execution) {
              changes.execution.push({ retired, survivor, ...execution });
            }
            if (conflict) {
              changes.signing.push({
                retired,
                survivor,
                kept: conflict.kept,
                discarded: conflict.discarded,
              });
            }
          },
        );
        writeProjectOrderAdmission(order, tx, command);
        return {
          ...changes,
          programChanges: programs.reconcileRank(order, command, tx),
        };
      },
      startupHistory: (command, tx) =>
        writeStartupHistory(owners, finishes, tx, command),
    };
  },
});

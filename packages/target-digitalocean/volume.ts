// SPDX-License-Identifier: LGPL-3.0-only
import { TargetError, type TargetSnapshot } from "@otk/target-contract";
import {
  type DigitalOceanPoolConfig,
  OTK_DO_TARGET_TAG,
  validateVolumeMount,
} from "./config.ts";
import type { DigitalOceanApiClient, DigitalOceanSnapshot } from "./do-api.ts";

export interface VolumePlan {
  readonly region: string;
  readonly mount: string;
  readonly sizeGb: number;
  readonly snapshotID?: string;
}

export interface MountedVolume {
  readonly volumeId: string;
  readonly volumeName: string;
  readonly mount: string;
}

const SNAPSHOT_ID_PATTERN =
  /^(?:\d+|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

export async function resolveVolumePlan(
  api: DigitalOceanApiClient,
  token: string,
  config: DigitalOceanPoolConfig,
  defaults: DigitalOceanPoolConfig,
  regionOverridden: boolean,
  signal?: AbortSignal,
): Promise<VolumePlan | undefined> {
  const { volumeSnapshot, volumeSizeGb } = config;
  if (!volumeSnapshot && volumeSizeGb === undefined) return undefined;
  const mount = validateVolumeMount(config.mount ?? config.workspace);
  if (!volumeSnapshot) {
    return { mount, region: config.region, sizeGb: volumeSizeGb! };
  }

  let snapshot: DigitalOceanSnapshot | undefined;
  const selector = volumeSnapshot === "latest"
    ? defaults.volumeSnapshot ?? volumeSnapshot
    : volumeSnapshot;
  if (SNAPSHOT_ID_PATTERN.test(selector)) {
    snapshot = await api.getSnapshot(token, selector, signal);
  } else {
    const snapshots = await api.listVolumeSnapshots(token, signal);
    snapshot = snapshots
      .filter((entry) =>
        entry.resource_type === "volume" &&
        (selector === "latest" || entry.name.startsWith(selector))
      )
      .sort((left, right) =>
        (right.created_at ?? "").localeCompare(left.created_at ?? "")
      )[0];
  }
  if (snapshot?.resource_type !== "volume") {
    throw new TargetError(
      "invalid_request",
      `No DigitalOcean volume snapshot matches "${volumeSnapshot}"`,
      { status: 400 },
    );
  }
  const regions = snapshot.regions ?? [];
  const region = regions.includes(config.region)
    ? config.region
    : regionOverridden
    ? undefined
    : regions[0];
  if (!region) {
    throw new TargetError(
      "invalid_request",
      `Volume snapshot ${snapshot.id} is not available in region ${config.region}`,
      { status: 400 },
    );
  }
  return {
    mount,
    region,
    snapshotID: snapshot.id,
    sizeGb: Math.max(volumeSizeGb ?? 0, snapshot.min_disk_size ?? 0, 1),
  };
}

export function mountedVolume(
  config: Readonly<Record<string, unknown>>,
): MountedVolume | undefined {
  const { volumeId, volumeName, mount } = config;
  if (
    typeof volumeId !== "string" || !volumeId ||
    typeof volumeName !== "string" || !volumeName ||
    typeof mount !== "string"
  ) return undefined;
  return { volumeId, volumeName, mount: validateVolumeMount(mount) };
}

export function isManagedVolumeSnapshot(
  snapshot: DigitalOceanSnapshot,
): boolean {
  return snapshot.resource_type === "volume" &&
    snapshot.tags?.includes(OTK_DO_TARGET_TAG) === true;
}

export function toTargetVolumeSnapshot(
  snapshot: DigitalOceanSnapshot,
): TargetSnapshot {
  const createdAt = Date.parse(snapshot.created_at ?? "");
  return {
    id: snapshot.id,
    name: snapshot.name,
    ...(Number.isFinite(createdAt) ? { createdAt } : {}),
    state: "ready",
  };
}

export async function findVolumeSnapshot(
  api: DigitalOceanApiClient,
  token: string,
  nameOrID: string,
  signal?: AbortSignal,
): Promise<DigitalOceanSnapshot> {
  if (SNAPSHOT_ID_PATTERN.test(nameOrID)) {
    const snapshot = await api.getSnapshot(token, nameOrID, signal);
    if (snapshot) return snapshot;
  } else {
    const matches = (await api.listVolumeSnapshots(token, signal))
      .filter((snapshot) => snapshot.name === nameOrID);
    if (matches.length > 1) {
      throw new TargetError(
        "invalid_request",
        "Multiple DigitalOcean snapshots have that name; use the snapshot ID",
        { status: 400 },
      );
    }
    if (matches.length === 1) return matches[0];
  }
  throw new TargetError("not_found", "DigitalOcean volume snapshot not found", {
    status: 404,
  });
}

const ROOT_COMMAND = `as_root() {
  if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi
}`;

const VOLUME_IDENTITY = `device=$1
mount=$2
test -b "$device"
test "$(as_root blkid -s TYPE -o value "$device")" = ext4
uuid=$(as_root blkid -s UUID -o value "$device")
test -n "$uuid"`;

export const DO_MOUNT_VOLUME_SCRIPT = `set -eu
${ROOT_COMMAND}
${VOLUME_IDENTITY}
owner=$3
as_root mkdir -p -- "$mount"
mount=$(realpath -- "$mount")
test "$mount" = "$2"
if mountpoint -q -- "$mount"; then
  test "$(findmnt -rn -M "$mount" -o UUID)" = "$uuid"
fi
points=$(findmnt -rn -S "$device" -o TARGET) || [ "$?" -eq 1 ]
while IFS= read -r point; do
  point=$(printf '%b' "$point")
  if [ -n "$point" ] && [ "$point" != "$mount" ]; then
    as_root umount -- "$point"
  fi
done <<< "$points"
if ! mountpoint -q -- "$mount"; then
  as_root mount -o defaults,noatime -- "$device" "$mount"
fi
test "$(findmnt -rn -T "$mount" -o UUID)" = "$uuid"
as_root chown -- "$owner:$owner" "$mount"
mkdir -p -- "$mount/tmp"
test -w "$mount/tmp"`;

export const DO_UNMOUNT_VOLUME_SCRIPT = `set -eu
${ROOT_COMMAND}
${VOLUME_IDENTITY}
test "$(findmnt -rn -M "$mount" -o UUID)" = "$uuid"
as_root sync
as_root umount -- "$mount"`;

export function volumeCommandArgs(
  script: string,
  volume: MountedVolume,
  sshUser: string,
): readonly string[] {
  return [
    "bash",
    "-c",
    script,
    "otk-volume",
    `/dev/disk/by-id/scsi-0DO_Volume_${volume.volumeName}`,
    volume.mount,
    sshUser,
  ];
}

// SPDX-License-Identifier: LGPL-3.0-only
export interface AdapterSetting {
  kind: string;
  label: string;
  description: string;
  enabled: boolean;
  applied: boolean;
  locked: boolean;
}

export interface AdapterSettingsSnapshot {
  items: readonly AdapterSetting[];
}

export interface AdapterSet {
  kind: string;
  enabled: boolean;
  force?: boolean;
}

export interface AdapterRpcMethods {
  "adapters.list": {
    params: Record<string, never>;
    result: AdapterSettingsSnapshot;
  };
  "adapters.set": { params: AdapterSet; result: null };
}

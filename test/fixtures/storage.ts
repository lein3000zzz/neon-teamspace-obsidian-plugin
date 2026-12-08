import type { PluginStorage } from "../../src/store";

/** A vault's data.json, which a sync tool carries to every device. */
export interface SharedData {
  data: unknown;
}

/** A device's storage: the shared data.json, and its own local storage. */
export interface DeviceStorage extends PluginStorage {
  local: Map<string, unknown>;
}

const copy = (value: unknown): unknown =>
  value === undefined ? null : (JSON.parse(JSON.stringify(value)) as unknown);

/** The storage of one device of a vault whose data.json is `shared`; values go through JSON. */
export function deviceStorage(shared: SharedData): DeviceStorage {
  const local = new Map<string, unknown>();
  return {
    local,
    loadData: () => Promise.resolve(copy(shared.data)),
    saveData: (data) => {
      shared.data = copy(data);
      return Promise.resolve();
    },
    loadLocal: (key) => (local.has(key) ? copy(local.get(key)) : null),
    saveLocal: (key, value) => {
      if (value === null) local.delete(key);
      else local.set(key, copy(value));
    },
  };
}

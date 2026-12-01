import { readSqliteBackedJson, saveSqliteBackedValue } from "../app/sqliteStorage";

export const EXPERT_LIBRARY_STORAGE_KEY = "omni_expert_library_v1";

export type ExpertLibraryRecord = {
  id: string;
  name: string;
  description: string;
  category: string;
  avatar?: string;
  kind: "agent" | "team";
  packageVersion: string;
  packageSize: number;
  expandedSize: number;
  sha256: string;
  packageId: string;
  packagePath: string;
  source: string;
  catalogEntryId?: string;
  catalogPlugin?: string;
  sourceSha256?: string;
  sourceIntegrity?: "unverified-source" | "catalog-sha256-verified";
  license: string;
  importedAt: number;
  installedIds: string[];
};

type ExpertLibraryStore = { records: ExpertLibraryRecord[] };

const listeners = new Set<() => void>();
let signature = "";
let snapshot: readonly ExpertLibraryRecord[] = [];

function readStore(): ExpertLibraryStore {
  const value = readSqliteBackedJson<Partial<ExpertLibraryStore>>(EXPERT_LIBRARY_STORAGE_KEY, {});
  return { records: Array.isArray(value.records) ? value.records : [] };
}

function writeStore(store: ExpertLibraryStore) {
  saveSqliteBackedValue(EXPERT_LIBRARY_STORAGE_KEY, JSON.stringify(store));
  signature = "";
  listeners.forEach((listener) => listener());
}

export const expertLibraryRegistry = {
  getSnapshot(): readonly ExpertLibraryRecord[] {
    const records = readStore().records;
    const nextSignature = JSON.stringify(records);
    if (signature !== nextSignature) {
      signature = nextSignature;
      snapshot = records;
    }
    return snapshot;
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  list(): ExpertLibraryRecord[] { return readStore().records; },
  get(id: string): ExpertLibraryRecord | null { return readStore().records.find((record) => record.id === id) ?? null; },
  save(record: ExpertLibraryRecord): ExpertLibraryRecord {
    const store = readStore();
    const index = store.records.findIndex((current) => current.id === record.id);
    if (index < 0) store.records.push(record);
    else store.records[index] = record;
    writeStore(store);
    return record;
  },
  setInstalledIds(id: string, installedIds: string[]): boolean {
    const store = readStore();
    const record = store.records.find((entry) => entry.id === id);
    if (!record) return false;
    record.installedIds = [...new Set(installedIds)];
    writeStore(store);
    return true;
  },
  removeInstalledId(installedId: string): boolean {
    const store = readStore();
    let changed = false;
    for (const record of store.records) {
      if (!record.installedIds.includes(installedId)) continue;
      record.installedIds = record.installedIds.filter((id) => id !== installedId);
      changed = true;
    }
    if (changed) writeStore(store);
    return changed;
  },
};

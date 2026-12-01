import { readSqliteBackedJson, saveSqliteBackedValue } from "../app/sqliteStorage";
import type { PluginManifest } from "./types";
import type { ExpertTeam } from "./expertTeams";

const EXPERT_DRAFTS_STORAGE_KEY = "omni_expert_drafts_v1";
export const EXPERT_DRAFT_SAVED_EVENT = "omni:expert-draft-saved";

export type ExpertDraft = {
  manifest: PluginManifest;
  updatedAt: number;
};

export type ExpertTeamDraft = {
  team: ExpertTeam;
  updatedAt: number;
};

type ExpertDraftStore = {
  experts: ExpertDraft[];
  teams: ExpertTeamDraft[];
};

const listeners = new Set<() => void>();
let snapshotSignature = "";
let snapshot: Readonly<ExpertDraftStore> = { experts: [], teams: [] };

function readStore(): ExpertDraftStore {
  const value = readSqliteBackedJson<Partial<ExpertDraftStore>>(EXPERT_DRAFTS_STORAGE_KEY, {});
  return {
    experts: Array.isArray(value.experts) ? value.experts : [],
    teams: Array.isArray(value.teams) ? value.teams : [],
  };
}

function writeStore(store: ExpertDraftStore): void {
  saveSqliteBackedValue(EXPERT_DRAFTS_STORAGE_KEY, JSON.stringify(store));
  snapshotSignature = "";
  listeners.forEach((listener) => listener());
}

function notifyDraftSaved(kind: "expert" | "team"): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(EXPERT_DRAFT_SAVED_EVENT, { detail: { kind } }));
  }
}

export const expertDraftRegistry = {
  getSnapshot(): Readonly<ExpertDraftStore> {
    const store = readStore();
    const signature = JSON.stringify(store);
    if (signature !== snapshotSignature) {
      snapshotSignature = signature;
      snapshot = store;
    }
    return snapshot;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  list(): ExpertDraftStore {
    return readStore();
  },

  getExpert(id: string): ExpertDraft | null {
    return readStore().experts.find((entry) => entry.manifest.id === id) ?? null;
  },

  getTeam(id: string): ExpertTeamDraft | null {
    return readStore().teams.find((entry) => entry.team.id === id) ?? null;
  },

  saveExpert(manifest: PluginManifest): ExpertDraft {
    const store = readStore();
    const draft = { manifest, updatedAt: Date.now() };
    const index = store.experts.findIndex((entry) => entry.manifest.id === manifest.id);
    if (index < 0) store.experts.push(draft);
    else store.experts[index] = draft;
    writeStore(store);
    notifyDraftSaved("expert");
    return draft;
  },

  saveTeam(team: ExpertTeam): ExpertTeamDraft {
    const store = readStore();
    const draft = { team, updatedAt: Date.now() };
    const index = store.teams.findIndex((entry) => entry.team.id === team.id);
    if (index < 0) store.teams.push(draft);
    else store.teams[index] = draft;
    writeStore(store);
    notifyDraftSaved("team");
    return draft;
  },

  removeExpert(id: string): boolean {
    const store = readStore();
    const next = store.experts.filter((entry) => entry.manifest.id !== id);
    if (next.length === store.experts.length) return false;
    store.experts = next;
    writeStore(store);
    return true;
  },

  removeTeam(id: string): boolean {
    const store = readStore();
    const next = store.teams.filter((entry) => entry.team.id !== id);
    if (next.length === store.teams.length) return false;
    store.teams = next;
    writeStore(store);
    return true;
  },
};

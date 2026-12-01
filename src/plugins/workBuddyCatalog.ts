import { readSqliteBackedJson, saveSqliteBackedValue } from "../app/sqliteStorage";

export const WORKBUDDY_CATALOG_STORAGE_KEY = "omni_workbuddy_expert_catalog_v1";

export type WorkBuddyCatalogCategory = {
  id: string;
  name: string;
  description: string;
};

export type WorkBuddyCatalogEntry = {
  id: string;
  plugin: string;
  expertType: "agent" | "team";
  categoryId: string;
  name: string;
  profession: string;
  description: string;
  avatar?: string;
  bundleUrl?: string;
  sha256?: string;
  updatedAt?: string;
  license?: string;
};

export type WorkBuddyCatalog = {
  categories: WorkBuddyCatalogCategory[];
  experts: WorkBuddyCatalogEntry[];
  meta: { lastUpdated?: string; count?: number };
  sourceUrl: string;
  fetchedAt: number;
};

type LocalizedText = string | { zh?: string; en?: string } | null | undefined;
type RawCategory = { id?: unknown; name?: LocalizedText; description?: LocalizedText };
type RawEntry = {
  id?: unknown;
  plugin?: unknown;
  expertType?: unknown;
  categoryId?: unknown;
  displayName?: LocalizedText;
  profession?: LocalizedText;
  description?: LocalizedText;
  avatar?: unknown;
  bundleUrl?: unknown;
  sha256?: unknown;
  bundleSha256?: unknown;
  updatedAt?: unknown;
  license?: unknown;
};

function localized(value: LocalizedText): string {
  if (typeof value === "string") return value.trim();
  return value?.zh?.trim() || value?.en?.trim() || "";
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function resolveCatalogAsset(value: string, sourceUrl: string): string {
  if (!value.startsWith("/")) return value;
  try {
    const base = new URL(sourceUrl);
    const asset = new URL(value.replace(/^\/+/, ""), base);
    return asset.protocol === "https:" && asset.origin === base.origin ? asset.href : value;
  } catch {
    return value;
  }
}

export function normalizeWorkBuddyCatalog(value: unknown): WorkBuddyCatalog {
  if (!value || typeof value !== "object") throw new Error("专家目录格式无效");
  const raw = value as { categories?: unknown; experts?: unknown; meta?: unknown; sourceUrl?: unknown; fetchedAt?: unknown };
  if (!Array.isArray(raw.categories) || !Array.isArray(raw.experts)) throw new Error("专家目录缺少分类或条目");
  const sourceUrl = text(raw.sourceUrl);
  const categories = (raw.categories as RawCategory[])
    .map((item) => ({ id: text(item.id), name: localized(item.name) || text(item.id), description: localized(item.description) }))
    .filter((item) => item.id);
  const categoryIds = new Set(categories.map((item) => item.id));
  const experts = (raw.experts as RawEntry[]).flatMap((item) => {
    const id = text(item.id);
    const plugin = text(item.plugin);
    const categoryId = text(item.categoryId);
    const expertType = item.expertType === "team" ? "team" : item.expertType === "agent" ? "agent" : null;
    if (!id || !plugin || !expertType || !categoryIds.has(categoryId)) return [];
    const avatar = resolveCatalogAsset(text(item.avatar), sourceUrl);
    const bundleUrl = text(item.bundleUrl);
    const sha256 = text(item.sha256) || text(item.bundleSha256);
    return [{
      id,
      plugin,
      expertType: expertType as "agent" | "team",
      categoryId,
      name: localized(item.displayName) || localized(item.profession) || plugin,
      profession: localized(item.profession),
      description: localized(item.description),
      ...(avatar ? { avatar } : {}),
      ...(bundleUrl ? { bundleUrl } : {}),
      ...(sha256 ? { sha256 } : {}),
      ...(text(item.updatedAt) ? { updatedAt: text(item.updatedAt) } : {}),
      ...(text(item.license) ? { license: text(item.license) } : {}),
    }];
  });
  const meta = raw.meta && typeof raw.meta === "object" ? raw.meta as WorkBuddyCatalog["meta"] : {};
  return {
    categories,
    experts,
    meta,
    sourceUrl,
    fetchedAt: typeof raw.fetchedAt === "number" ? raw.fetchedAt : 0,
  };
}

export function readCachedWorkBuddyCatalog(): WorkBuddyCatalog | null {
  const cached = readSqliteBackedJson<WorkBuddyCatalog | null>(WORKBUDDY_CATALOG_STORAGE_KEY, null);
  if (!cached) return null;
  try { return normalizeWorkBuddyCatalog(cached); }
  catch { return null; }
}

export function cacheWorkBuddyCatalog(catalog: WorkBuddyCatalog): void {
  saveSqliteBackedValue(WORKBUDDY_CATALOG_STORAGE_KEY, JSON.stringify(catalog));
}

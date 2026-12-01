import { describe, expect, it } from "vitest";
import { normalizeWorkBuddyCatalog } from "./workBuddyCatalog";

describe("normalizeWorkBuddyCatalog", () => {
  it("maps category, type, localized text and package metadata", () => {
    const catalog = normalizeWorkBuddyCatalog({
      categories: [{ id: "02-Engineering", name: { zh: "技术工程", en: "Engineering" }, description: { zh: "研发领域" } }],
      experts: [{
        id: "CloudOpsTeam",
        plugin: "cloud-ops-team",
        expertType: "team",
        categoryId: "02-Engineering",
        displayName: { zh: "云运维专家团" },
        profession: { zh: "云平台运维" },
        description: { zh: "云平台团队运维协作" },
        avatar: "/avatars/CloudOpsTeam.png",
        bundleUrl: "https://example.test/cloud-ops-team.tar.gz",
        updatedAt: "2026-11-30T00:00:00Z",
        sha256: "a".repeat(64),
      }],
      meta: { count: 1 },
      sourceUrl: "https://example.test/catalog.json",
      fetchedAt: 123,
    });

    expect(catalog.categories[0]).toMatchObject({ id: "02-Engineering", name: "技术工程", description: "研发领域" });
    expect(catalog.experts[0]).toMatchObject({
      id: "CloudOpsTeam",
      plugin: "cloud-ops-team",
      expertType: "team",
      categoryId: "02-Engineering",
      name: "云运维专家团",
      description: "云平台团队运维协作",
      avatar: "https://example.test/avatars/CloudOpsTeam.png",
      sha256: "a".repeat(64),
    });
  });

  it("drops entries with an unknown category or invalid type", () => {
    const catalog = normalizeWorkBuddyCatalog({
      categories: [{ id: "known", name: "Known" }],
      experts: [
        { id: "a", plugin: "a", expertType: "agent", categoryId: "unknown" },
        { id: "b", plugin: "b", expertType: "other", categoryId: "known" },
      ],
    });
    expect(catalog.experts).toEqual([]);
  });

  it("rejects malformed catalog shape", () => {
    expect(() => normalizeWorkBuddyCatalog({ experts: [] })).toThrow("专家目录缺少分类或条目");
  });
});

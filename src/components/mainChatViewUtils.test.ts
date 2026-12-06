import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  clampPanelWidth,
  aggregateSkillUsage,
  readStoredPanelWidth,
  MAIN_LAYOUT_TOPIC_WIDTH_STORAGE_KEY,
} from "./mainChatViewUtils";

const readSqliteBackedValue = vi.fn<() => string | null>();

vi.mock("../app/sqliteStorage", () => ({
  readSqliteBackedValue: () => readSqliteBackedValue(),
}));

describe("mainChatViewUtils", () => {
  beforeEach(() => {
    readSqliteBackedValue.mockReset();
  });

  describe("clampPanelWidth", () => {
    it("returns value when inside range", () => {
      expect(clampPanelWidth(300, 220, 520)).toBe(300);
    });

    it("clamps to min", () => {
      expect(clampPanelWidth(100, 220, 520)).toBe(220);
    });

    it("clamps to max", () => {
      expect(clampPanelWidth(900, 220, 520)).toBe(520);
    });
  });

  describe("readStoredPanelWidth", () => {
    it("returns fallback when no saved value", () => {
      readSqliteBackedValue.mockReturnValue(null);
      expect(readStoredPanelWidth(MAIN_LAYOUT_TOPIC_WIDTH_STORAGE_KEY, 240, 220, 520)).toBe(240);
    });

    it("returns saved value when valid", () => {
      readSqliteBackedValue.mockReturnValue("360");
      expect(readStoredPanelWidth(MAIN_LAYOUT_TOPIC_WIDTH_STORAGE_KEY, 240, 220, 520)).toBe(360);
    });

    it("clamps saved value to max", () => {
      readSqliteBackedValue.mockReturnValue("900");
      expect(readStoredPanelWidth(MAIN_LAYOUT_TOPIC_WIDTH_STORAGE_KEY, 240, 220, 520)).toBe(520);
    });

    it("clamps saved value to min", () => {
      readSqliteBackedValue.mockReturnValue("100");
      expect(readStoredPanelWidth(MAIN_LAYOUT_TOPIC_WIDTH_STORAGE_KEY, 240, 220, 520)).toBe(220);
    });

    it("returns fallback for non-numeric saved value", () => {
      readSqliteBackedValue.mockReturnValue("not-a-number");
      expect(readStoredPanelWidth(MAIN_LAYOUT_TOPIC_WIDTH_STORAGE_KEY, 240, 220, 520)).toBe(240);
    });
  });

  describe("aggregateSkillUsage", () => {
    it("keeps loaded and failed evidence separate while preferring the strongest state", () => {
      const messages = [
        { role: "project", content: "", skillUsage: [{ skillId: "report", state: "catalog-visible", contentHash: "h0" }] } as never,
        { role: "project", content: "", agentHost: { sessionId: "s", turn: 3, completedSeq: 3 }, skillUsage: [{ skillId: "report", state: "load-failed", contentHash: "h1", failureReason: "missing" }] } as never,
        { role: "project", content: "", agentHost: { sessionId: "s", turn: 5, completedSeq: 5 }, skillUsage: [{ skillId: "report", state: "loaded-by-model", contentHash: "h2" }] } as never,
        { role: "project", content: "", skillUsage: [{ skillId: "writer", state: "explicit-user-invoked", contentHash: "h3" }] } as never,
      ];
      const aggregated = aggregateSkillUsage(messages, { getManifest: (id) => id === "report" ? { name: "报告生成" } : null });
      expect(aggregated).toHaveLength(2);
      const report = aggregated.find((entry) => entry.skillId === "report");
      expect(report).toMatchObject({
        displayName: "报告生成",
        lastState: "loaded-by-model",
        lastStateAt: 5,
        loadedTurns: [3, 5],
        failedTurns: [3],
      });
      expect(aggregated[0].skillId).toBe("report");
    });

    it("ignores empty evidence ids and sorts Chinese display names", () => {
      const messages = [
        { role: "project", content: "", skillUsage: [{ skillId: "(empty)", state: "load-failed", contentHash: "" }] } as never,
        { role: "project", content: "", skillUsage: [{ skillId: "b", state: "catalog-visible", contentHash: "h" }] } as never,
        { role: "project", content: "", skillUsage: [{ skillId: "a", state: "catalog-visible", contentHash: "h" }] } as never,
      ];
      const aggregated = aggregateSkillUsage(messages, { getManifest: () => ({ name: "中文技能" }) });
      expect(aggregated.map((entry) => entry.skillId)).toEqual(["a", "b"]);
      expect(aggregated.every((entry) => entry.displayName === "中文技能")).toBe(true);
    });
  });
});

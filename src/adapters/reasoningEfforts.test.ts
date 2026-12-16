import { describe, expect, it } from "vitest";
import { normalizeReasoningEfforts, ReasoningEffort, reasoningWireValue, validateReasoningEfforts } from "./reasoningEfforts";
import { resolvePreferredReasoningEffort, resolveReasoningEffort, resolveReasoningEffortMap, resolveReasoningEfforts } from "./chatOptions";
import type { ModelConfig } from "./types";

const model: ModelConfig = { id: "gateway:unknown", provider: "gateway", name: "Unknown", maxTokens: 1000000, supportsVision: false, supportsStreaming: true };

describe("reasoning declarations", () => {
  it("preserves legacy arrays, custom wire values and native off", () => {
    expect(normalizeReasoningEfforts([ReasoningEffort.Off, ReasoningEffort.High])).toEqual({ off: null, high: "high" });
    expect(normalizeReasoningEfforts([])).toBeUndefined();
    expect(reasoningWireValue(ReasoningEffort.Max, { max: "ultra" })).toBe("ultra");
    expect(reasoningWireValue(ReasoningEffort.Off, { off: null, high: "high" })).toBeUndefined();
    expect(() => reasoningWireValue(ReasoningEffort.Low, { high: "high" })).toThrow("不支持");
  });

  it("inherits only known catalog metadata; false disables inheritance", () => {
    expect(resolveReasoningEfforts({ ...model, thinking: true } as ModelConfig)).toEqual([]);
    expect(resolveReasoningEffortMap({ ...model, requestModelId: "o3-mini" })).toEqual({ low: "low", medium: "medium", high: "high" });
    expect(resolveReasoningEfforts({ ...model, requestModelId: "o3-mini", reasoningEfforts: false })).toEqual([]);
    expect(resolveReasoningEffort({ ...model, requestModelId: "deepseek-flash" })).toBe("high");
  });

  it("does not pick the lowest effort; only declared off is the automatic default", () => {
    const configured = { ...model, reasoningEfforts: { high: "high", max: "ultra" } };
    expect(resolveReasoningEffort(configured)).toBeUndefined();
    expect(resolveReasoningEffort({ ...configured, reasoningEfforts: { off: null, high: "high" } })).toBe("off");
    expect(() => resolveReasoningEffort(configured, "low")).toThrow("不支持");
    expect(resolvePreferredReasoningEffort(configured, "low")).toBeUndefined();
    expect(resolvePreferredReasoningEffort(configured, "max")).toBe("max");
  });

  it("validates empty mappings, null values and protocol restrictions", () => {
    expect(validateReasoningEfforts({})).toBeTruthy();
    expect(validateReasoningEfforts(null as never)).toBeTruthy();
    expect(validateReasoningEfforts({ off: null })).toBeTruthy();
    expect(validateReasoningEfforts({ high: null })).toBeTruthy();
    expect(validateReasoningEfforts({ high: " " })).toBeTruthy();
    expect(validateReasoningEfforts({ max: "ultra" })).toBeUndefined();
    expect(validateReasoningEfforts({ off: null, high: "high" }, "gemini")).toBeTruthy();
    expect(validateReasoningEfforts({ low: "custom" }, "gemini")).toBeTruthy();
    expect(validateReasoningEfforts({ minimal: "minimal", high: "high" }, "gemini")).toBeUndefined();
    expect(validateReasoningEfforts({ low: "low", medium: "medium" }, "openai", "deepseek")).toBeTruthy();
    expect(validateReasoningEfforts({ off: null, low: "low", high: "high", max: "max" }, "openai", "deepseek")).toBeUndefined();
  });
});

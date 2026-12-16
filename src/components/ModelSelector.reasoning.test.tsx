import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ModelSelector from "./ModelSelector";
import { modelRegistry } from "../adapters/registry";
import { getUsagePreferencesForModel } from "../chat/storage";
import { createAgentModelConfig } from "../app/agentHostClient";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

describe("reasoning selection", () => {
  beforeEach(() => {
    localStorage.clear();
    modelRegistry.registerProvider("reasoning-selector", { apiKey: "test", protocol: "openai" });
    modelRegistry.addCustomModel("reasoning-selector", {
      id: "reasoning-selector:model", name: "Reasoning model", requestModelId: "model", supportsStreaming: true,
      reasoningEfforts: { high: "high", max: "ultra" },
    });
  });

  it("offers only declared levels and sends the saved choice through Agent Host", () => {
    render(<ModelSelector currentModel="reasoning-selector:model" onModelChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Reasoning model/ }));
    fireEvent.click(screen.getByRole("button", { name: /推理等级.*Default/ }));
    expect(screen.getByRole("button", { name: "High" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Max" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Max" }));
    expect(getUsagePreferencesForModel("reasoning-selector:model").reasoningEffort).toBe("max");
    expect(createAgentModelConfig("reasoning-selector:model")).toMatchObject({ reasoningEffort: "max", reasoningEffortMap: { high: "high", max: "ultra" } });
    fireEvent.click(screen.getByRole("button", { name: /Reasoning model/ }));
    fireEvent.click(screen.getByRole("button", { name: /推理等级.*Max/ }));
    fireEvent.click(screen.getByRole("button", { name: "Default" }));
    expect(createAgentModelConfig("reasoning-selector:model").reasoningEffort).toBeUndefined();
  });
});

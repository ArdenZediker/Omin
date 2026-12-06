import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => new Map<string, string>());

vi.mock("../app/sqliteStorage", () => ({
  readSqliteBackedValue: (key: string) => storage.get(key) ?? null,
  readSqliteBackedJson: <T,>(key: string, fallback: T): T => {
    const raw = storage.get(key);
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  },
  saveSqliteBackedValue: (key: string, value: string) => { storage.set(key, value); },
}));

vi.mock("../app/agentHostClient", () => ({
  subscribeAgentHostEvents: vi.fn(async () => () => undefined),
}));

const inspectAgentHostRun = vi.hoisted(() => vi.fn());
vi.mock("../app/agentHostRuntime", () => ({
  inspectAgentHostRun,
}));

import BackgroundRunDetails from "./BackgroundRunDetails";
import { createBackgroundSubAgentRecord } from "../chat/backgroundSubAgent";

describe("BackgroundRunDetails", () => {
  beforeEach(() => {
    storage.clear();
    inspectAgentHostRun.mockReset();
    inspectAgentHostRun.mockResolvedValue({
      hostSessionId: "child",
      events: [
        {
          seq: 1, sessionId: "child", type: "user/message", at: 1_000,
          payload: {
            turn: 1, step: 1,
            message: { id: "dispatch", role: "user", content: [], createdAt: 1_000 },
          },
        },
        {
          seq: 2, sessionId: "child", type: "run/recovered", at: 1_100,
          payload: {
            runId: "run-1", promptId: "dispatch", source: "subagent", unattended: true,
            attempt: 3, acceptanceSeq: 1,
            provider: "mock", model: "mock-model",
            toolSchemaFingerprint: "tool-secret", systemContextFingerprint: "system-secret",
          },
        },
        {
          seq: 3, sessionId: "child", type: "turn/completed", at: 2_000,
          payload: { turn: 1, reason: { kind: "completed" } },
        },
        {
          seq: 4, sessionId: "child", type: "session/tools-rehydrated", at: 2_050,
          payload: {
            runId: "run-1", promptId: "dispatch", source: "session/tools-configured",
            toolSchemaFingerprint: "rehydration-secret", toolCount: 5,
          },
        },
        {
          seq: 5, sessionId: "child", type: "tool/result", at: 2_100,
          payload: {
            turn: 1, step: 1, callId: "skill-1", name: "use_skill", isError: false,
            skillUsage: {
              skillId: "report", state: "loaded-by-model", version: "v1",
              contentHash: "evidence-hash", failureReason: undefined,
            },
            message: {
              id: "tool-result-1", role: "tool", createdAt: 2_100,
              content: [{ type: "text", text: "skill body" }],
            },
          },
        },
      ],
      running: false,
    });
    createBackgroundSubAgentRecord({
      runId: "run-1",
      parentSessionId: "parent-1",
      childSessionId: "child",
      task: "inspect files",
      model: "model-1",
    });
    const stored = storage.get("omni_background_sub_agent_v1:run-1");
    if (stored) {
      const record = JSON.parse(stored) as { hostInput?: { sessionId: string; promptId: string } };
      record.hostInput = { sessionId: "child", promptId: "dispatch" };
      storage.set("omni_background_sub_agent_v1:run-1", JSON.stringify(record));
    }
  });

  it("renders recovery credentials without sensitive fingerprints", async () => {
    render(<BackgroundRunDetails runId="run-1" />);
    const badge = await screen.findByText(/已安全恢复：执行凭据 mock · mock-model，第 3 次恢复/);
    expect(badge).toBeTruthy();
    expect(document.body.textContent).not.toContain("secret");
  });

  it("renders durable skill evidence without revealing evidence hashes", async () => {
    render(<BackgroundRunDetails runId="run-1" />);
    const skills = await screen.findByText(/^技能：report$/);
    expect(skills).toBeTruthy();
    expect(document.body.textContent).not.toContain("evidence-hash");
    expect(document.body.textContent).not.toContain("skill body");
  });

  it("renders rehydrated tool count without the schema fingerprint", async () => {
    render(<BackgroundRunDetails runId="run-1" />);
    const receipt = await screen.findByText(/已恢复工具目录：1 次 · 5 项/);
    expect(receipt).toBeTruthy();
    expect(document.body.textContent).not.toContain("secret");
  });
});

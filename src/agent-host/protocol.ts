import type {
  AgentEvent,
  AgentImage,
  AgentMessage,
  AgentModelConfig,
  AgentSessionId,
  AgentRunIdentity,
  AgentToolSchema,
} from "../agent-core";
import type {
  AgentProviderSettings,
  AgentProviderStatus,
} from "./provider-settings";
import type { NativeToolDescriptor } from "./native-bridge";
import type { ScheduledTaskRecord } from "../chat/types";
import type { AgentRunOutcome, AgentRunSelector } from "../agent-core/run-projection";

export interface HostToolResultKey {
  turn: number;
  step: number;
  callId: string;
  name: string;
}

export interface HostToolResultReceipt extends HostToolResultKey {
  isError: boolean;
  recovery?: "unknown-outcome" | "not-dispatched" | "policy-stopped";
}

export type HostRequest =
  | {
      kind: "request";
      id: string;
      command: "host.ping";
    }
  | {
      kind: "request";
      id: string;
      command: "host.shutdown";
    }
  | {
      kind: "request";
      id: string;
      command: "schedule.sync";
      params: { tasks: ScheduledTaskRecord[] };
    }
  | {
      kind: "request";
      id: string;
      command: "schedule.restore";
    }
  | {
      kind: "request";
      id: string;
      command: "session.create";
      params: { cwd: string; title?: string; project?: { id: string; title?: string }; history?: AgentMessage[]; contextRefresh?: boolean };
    }
  | {
      kind: "request";
      id: string;
      command: "session.fork";
      params: {
        sessionId: AgentSessionId;
        throughSeq: number;
        cwd: string;
        title?: string;
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.configure-tools";
      params: {
        sessionId: AgentSessionId;
        tools: NativeToolDescriptor[];
        catalogSkills?: import("../adapters/types").SkillUsageRecord[];
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.resume-queued-run";
      params: {
        sessionId: AgentSessionId;
        promptId: string;
        runId: string;
        tools: NativeToolDescriptor[];
        catalogSkills?: import("../adapters/types").SkillUsageRecord[];
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.compact";
      params: {
        sessionId: AgentSessionId;
        trace: import("../chat/compactionTrace").CompactionTrace;
        beforeMessageCount: number;
        afterMessageCount: number;
        messages?: import("../agent-core").AgentMessage[];
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.context-refresh";
      params: { sessionId: AgentSessionId; enabled: boolean; providerId?: string };
    }
  | {
      kind: "request";
      id: string;
      command: "session.context";
      params: {
        sessionId: AgentSessionId;
        requestId: string;
        turn: number;
        step: number;
        system?: string;
        sections?: import("../agent-core").AgentContextSection[];
        catalogSkills?: import("../adapters/types").SkillUsageRecord[];
        error?: string;
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.prompt" | "session.followup";
      params: {
        sessionId: AgentSessionId;
        content: string;
        images?: AgentImage[];
        userContext?: import("../agent-core").AgentUserContext;
        model: AgentModelConfig;
        system?: string;
        catalogSkills?: import("../adapters/types").SkillUsageRecord[];
        run?: AgentRunIdentity;
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.steer" | "session.inject";
      params: {
        sessionId: AgentSessionId;
        expectedTurn?: number;
        content: string;
        images?: AgentImage[];
        model: AgentModelConfig;
        system?: string;
        catalogSkills?: import("../adapters/types").SkillUsageRecord[];
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.composer-input";
      params: {
        sessionId: AgentSessionId;
        promptId: string;
        content: string;
        images?: AgentImage[];
        userContext?: import("../agent-core").AgentUserContext;
        model: AgentModelConfig;
        expectedTurn?: number;
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.update-composer-queue";
      params: {
        sessionId: AgentSessionId;
        promptId: string;
        action: { kind: "edit"; content: string } | { kind: "steer"; expectedTurn: number };
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.catalog-skills";
      params: { sessionId: AgentSessionId; catalogSkills?: import("../adapters/types").SkillUsageRecord[] };
    }
  | {
      kind: "request";
      id: string;
      command: "session.cancel";
      params: {
        sessionId: AgentSessionId;
        keepInbox?: boolean;
        reason?: string;
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.delete";
      params: { sessionId: AgentSessionId };
    }
  | {
      kind: "request";
      id: string;
      command: "session.remove-pending";
      params: { sessionId: AgentSessionId; promptId: string };
    }
  | {
      kind: "request";
      id: string;
      command: "session.when-idle";
      params: { sessionId: AgentSessionId };
    }
  | {
      kind: "request";
      id: string;
      command: "session.status";
      params: { sessionId: AgentSessionId };
    }
  | {
      kind: "request";
      id: string;
      command: "session.events";
      params: {
        sessionId: AgentSessionId;
        afterSeq?: number;
        limit?: number;
      };
    }
  | {
      kind: "request";
      id: string;
      command: "session.inspect";
      params: {
        sessionId: AgentSessionId;
        afterSeq?: number;
        limit?: number;
      };
    }
  | {
      kind: "request";
      id: string;
      command: "run.outcome";
      params: { sessionId: AgentSessionId } & AgentRunSelector;
    }
  | {
      kind: "request";
      id: string;
      command: "session.tool-receipts";
      params: { sessionId: AgentSessionId; calls: HostToolResultKey[] };
    }
  | {
      kind: "request";
      id: string;
      command: "tools.list";
      params?: { sessionId?: AgentSessionId };
    }
  | {
      kind: "request";
      id: string;
      command: "tools.configure";
      params: { tools: NativeToolDescriptor[] };
    }
  | {
      kind: "request";
      id: string;
      command: "provider.configure";
      params: AgentProviderSettings;
    }
  | {
      kind: "request";
      id: string;
      command: "provider.remove";
      params: { provider: string };
    }
  | {
      kind: "request";
      id: string;
      command: "provider.list";
    };

export type HostCommand = HostRequest["command"];

export type HostResult =
  | { pong: true; protocolVersion: 1 }
  | { sessionId: AgentSessionId }
  | { forkedSessionId: AgentSessionId }
  | { promptId: string }
  | { mode: "steer" | "followup" }
  | { updated: boolean }
  | { removed: boolean }
  | { running: boolean }
  | { events: AgentEvent[] }
  | { events: AgentEvent[]; running: boolean; assistantStream: import("../agent-core").AgentAssistantStreamBaseline }
  | { outcome: AgentRunOutcome | null }
  | { receipts: HostToolResultReceipt[] }
  | { tools: AgentToolSchema[] }
  | { count: number }
  | AgentProviderStatus
  | { providers: AgentProviderStatus[] }
  | Record<string, never>;

export type HostResponse =
  | {
      kind: "response";
      id: string;
      ok: true;
      result: HostResult;
    }
  | {
      kind: "response";
      id: string;
      ok: false;
      error: { message: string; code?: string };
    };

export type HostNotification = {
  kind: "event";
  event: AgentEvent;
} | {
  kind: "schedule.due";
  taskId: string;
  scheduledAt: number;
  slotKey: string;
  taskFingerprint: string;
  taskSnapshot: ScheduledTaskRecord;
};

export type HostServerMessage = HostResponse | HostNotification;

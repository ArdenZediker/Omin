import type { AgentContextSection, AgentMessage } from "./types";

export function isRuntimeContextMessage(message: AgentMessage): boolean {
  return message.source?.kind === "runtime-context";
}

export function buildRuntimeContextMessage(
  sections: readonly AgentContextSection[], messages: readonly AgentMessage[], id: string, createdAt: number,
  hadPreviousSnapshot = false,
): AgentMessage | undefined {
  const current = sections.filter((section) => section.placement === "runtime");
  const previous = [...messages].reverse().find(isRuntimeContextMessage);
  const hasPreviousSnapshot = previous !== undefined || hadPreviousSnapshot;
  if (!hasPreviousSnapshot && current.length === 0) return undefined;
  if (JSON.stringify(previous?.source?.sections) === JSON.stringify(current)) return undefined;
  const body = current.map((section) => section.text).join("\n\n")
    .replace(/<\/system-reminder\s*>/gi, (tag) => `<\\${tag.slice(1)}`);
  const text = current.length === 0
    ? "Current runtime context: none. Earlier runtime-context snapshots no longer apply."
    : [hasPreviousSnapshot
      ? "The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries."
      : "The following information describes your current session:", body].join("\n\n");
  return {
    id, createdAt, role: "user", content: [{ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` }],
    source: { kind: "runtime-context", sections: structuredClone(current) },
  };
}

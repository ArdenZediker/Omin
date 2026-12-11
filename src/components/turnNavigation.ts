import type { Message } from "../adapters/types";
import type { AgentHostTurnOutlineEntry } from "../chat/agentHostProjection";

export interface TurnNavigationItem extends AgentHostTurnOutlineEntry {
  messageIndex?: number;
}

function preview(text: string, limit: number): string {
  const normalized = text.slice(0, limit * 2).replace(/\s+/g, " ").trim();
  return normalized.length > limit
    ? `${normalized.slice(0, limit - 1).trimEnd()}…`
    : normalized;
}

export function buildTurnNavigationItems(
  messages: readonly Message[],
  outline: readonly AgentHostTurnOutlineEntry[],
): TurnNavigationItem[] {
  const byTurn = new Map<number, TurnNavigationItem>(outline.map((entry) => [entry.turn, entry]));
  const groups: { messageIndex: number; prompt: string; response: string; turn?: number }[] = [];
  let current: (typeof groups)[number] | undefined;
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role === "user") {
      current = { messageIndex, prompt: preview(message.content, 80), response: "" };
      groups.push(current);
    } else if (message.role === "project" || message.role === "assistant") {
      if (message.agentHost && (!current || current.turn !== undefined && current.turn !== message.agentHost.turn)) {
        current = { messageIndex, prompt: "", response: "", turn: message.agentHost.turn };
        groups.push(current);
      }
      if (!current) continue;
      if (message.agentHost) current.turn = message.agentHost.turn;
      const response = preview(message.content, 160);
      if (response) current.response = response;
    }
  }

  const usedTurns = new Set(groups.flatMap((group) => group.turn === undefined ? [] : [group.turn]));
  let nextTurn = Math.max(0, ...outline.map((entry) => entry.turn), ...usedTurns) + 1;
  for (const group of groups) {
    const matching = group.turn === undefined && group.prompt
      ? outline.find((entry) => !usedTurns.has(entry.turn) && preview(entry.prompt, 80) === group.prompt)
      : undefined;
    const turn = group.turn ?? matching?.turn ?? nextTurn++;
    usedTurns.add(turn);
    const historical = byTurn.get(turn);
    byTurn.set(turn, {
      turn,
      seq: historical?.seq ?? 0,
      prompt: group.prompt || historical?.prompt || "",
      response: group.response || historical?.response || "",
      messageIndex: group.messageIndex,
    });
  }
  return [...byTurn.values()].sort((left, right) => left.turn - right.turn);
}

import catalogData from "./generated/piAiCatalog.json";
import type { DiscoveredModel, ModelProtocol } from "./types";
import { ReasoningEffort, type ReasoningEffortMap } from "./reasoningEfforts";

type CatalogWireApi =
  | "anthropic-messages"
  | "azure-openai-responses"
  | "bedrock-converse-stream"
  | "google-generative-ai"
  | "google-interactions"
  | "google-vertex"
  | "mistral-conversations"
  | "openai-codex-responses"
  | "openai-completions"
  | "openai-responses"
  | "pi-messages"
  | "typesafe-system-one";

interface CatalogEntry {
  id: string;
  name: string;
  provider: string;
  api: CatalogWireApi;
  baseUrl: string;
  contextWindow: number;
  maxTokens: number;
  input: string[];
  thinking: boolean;
  thinkingLevelMap?: Record<string, string | null> | ReasoningEffort[] | null;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  raw: Record<string, unknown>;
}

export interface PiAiCatalogModel extends DiscoveredModel {
  id: string;
  name: string;
  provider: string;
  api: CatalogWireApi;
  protocol: ModelProtocol;
  baseUrl: string;
  contextWindow: number;
  maxTokens: number;
  input: string[];
  thinking: boolean;
  thinkingLevelMap?: ReasoningEffortMap | ReasoningEffort[] | false;
  pricing: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

const catalog = catalogData as CatalogEntry[];

function mapProtocol(api: CatalogWireApi): ModelProtocol {
  if (api === "anthropic-messages") return "claude";
  if (api === "google-generative-ai" || api === "google-vertex" || api === "google-interactions") return "gemini";
  return "openai";
}

function normalizeReasoningMap(entry: CatalogEntry): ReasoningEffortMap | ReasoningEffort[] | false | undefined {
  const value = entry.thinkingLevelMap;
  if (!entry.thinking) return false;
  if (!value) return undefined;
  if (Array.isArray(value)) {
    const levels = value.filter((level): level is ReasoningEffort => Object.values(ReasoningEffort).includes(level as ReasoningEffort));
    return levels.length > 0 ? levels : undefined;
  }
  const map: ReasoningEffortMap = {};
  for (const [level, wire] of Object.entries(value)) {
    if (Object.values(ReasoningEffort).includes(level as ReasoningEffort)) {
      map[level as ReasoningEffort] = wire;
    }
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

const modelsByProvider = new Map<string, PiAiCatalogModel[]>();
for (const entry of catalog) {
  const model: PiAiCatalogModel = {
    id: entry.id,
    name: entry.name,
    provider: entry.provider,
    api: entry.api,
    protocol: mapProtocol(entry.api),
    baseUrl: entry.baseUrl,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    maxContextWindow: entry.contextWindow,
    supportsVision: entry.input.includes("image"),
    toolCalling: true,
    thinking: entry.thinking,
    input: entry.input,
    thinkingLevelMap: normalizeReasoningMap(entry),
    reasoningEfforts: normalizeReasoningMap(entry),
    pricing: entry.cost,
  };
  const list = modelsByProvider.get(entry.provider) ?? [];
  list.push(model);
  modelsByProvider.set(entry.provider, list);
}

export function getPiAiCatalogProviders(): string[] {
  return [...modelsByProvider.keys()];
}

export function getPiAiCatalogModels(provider: string): PiAiCatalogModel[] {
  return modelsByProvider.get(provider) ?? [];
}

export function getPiAiCatalogModel(provider: string, id: string): PiAiCatalogModel | undefined {
  return modelsByProvider.get(provider)?.find((model) => model.id === id);
}

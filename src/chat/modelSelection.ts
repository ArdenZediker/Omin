import type { ModelConfig } from "../adapters/types";
import { ScheduledTaskSetupError } from "./scheduledTaskResources";

export function resolveAvailableModelId(
  candidateModelId: string | null | undefined,
  availableModels: ModelConfig[]
) {
  const normalized = candidateModelId?.trim() ?? "";
  if (!normalized) {
    return "";
  }

  return availableModels.some((model) => model.id === normalized) ? normalized : "";
}

export function resolveCurrentModelId(options: {
  savedModelId?: string | null;
  registryModelId?: string | null;
  availableModels: ModelConfig[];
}) {
  const savedModelId = resolveAvailableModelId(options.savedModelId, options.availableModels);
  if (savedModelId) {
    return savedModelId;
  }

  const registryModelId = resolveAvailableModelId(options.registryModelId, options.availableModels);
  if (registryModelId) {
    return registryModelId;
  }

  return options.availableModels[0]?.id ?? "";
}

export function resolveExecutionModelId(options: {
  projectModelId?: string | null;
  currentModelId?: string | null;
  availableModels: ModelConfig[];
}) {
  const projectModelId = resolveAvailableModelId(options.projectModelId, options.availableModels);
  if (projectModelId) {
    return projectModelId;
  }

  const currentModelId = resolveAvailableModelId(options.currentModelId, options.availableModels);
  if (currentModelId) {
    return currentModelId;
  }

  return options.availableModels[0]?.id ?? "";
}

/** Scheduled tasks keep their selected model stable across runs and restarts. */
export function resolveScheduledTaskModelId(
  scheduledModelId: string | null | undefined,
  availableModels: ModelConfig[],
): string | null {
  const normalized = scheduledModelId?.trim() ?? "";
  if (!normalized) return null;
  if (availableModels.some((model) => model.id === normalized)) return normalized;
  throw new ScheduledTaskSetupError(`定时任务绑定的模型「${normalized}」当前不可用，请在任务编辑页选择可用模型后重试。`);
}

import type { ModelProtocol, RetryPolicyConfig } from "../adapters/types";

export interface AgentProviderSettings {
  provider: string;
  apiKey: string;
  baseUrl?: string;
  protocol?: ModelProtocol;
  customHeaders?: Record<string, string>;
  retryPolicy?: RetryPolicyConfig;
}

export interface AgentProviderStatus {
  provider: string;
  protocol: ModelProtocol;
  baseUrl?: string;
  hasApiKey: boolean;
}

export interface AgentProviderRegistry {
  configureProvider(settings: AgentProviderSettings): AgentProviderStatus;
  removeProvider(provider: string): boolean;
  listProviders(): AgentProviderStatus[];
}

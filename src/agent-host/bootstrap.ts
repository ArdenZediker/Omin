import { join } from "node:path";
import {
  AgentRuntime,
  AgentPromptProviders,
  AgentToolRegistry,
  JsonlSessionEventStore,
  type SessionEventStore,
} from "../agent-core";
import { AdapterModelProvider } from "./adapter-model-provider";
import { AgentHost, type HostToolConfigurator } from "./host";
import { FileEventLogPort } from "./node-event-log";
import { ScheduledTaskHostController } from "./schedule-controller";
import { FileScheduleWakeStore } from "./schedule-wake-store";
import { FileScheduleTaskStore } from "./schedule-task-store";
import { createProjectInstructionsProvider } from "./project-instructions";

export interface PersistentAgentHostOptions {
  dataDir: string;
  tools?: AgentToolRegistry;
  toolConfigurator?: HostToolConfigurator;
  store?: SessionEventStore;
}

export interface PersistentAgentHost {
  host: AgentHost;
  providers: AdapterModelProvider;
  runtime: AgentRuntime;
  store: SessionEventStore;
  scheduleController: ScheduledTaskHostController;
}

export function createPersistentAgentHost(
  options: PersistentAgentHostOptions,
): PersistentAgentHost {
  const store = options.store
    ?? new JsonlSessionEventStore(new FileEventLogPort(options.dataDir));
  const providers = new AdapterModelProvider();
  const promptProviders = new AgentPromptProviders();
  promptProviders.register(createProjectInstructionsProvider());
  const runtime = new AgentRuntime({
    store,
    model: providers,
    promptProviders,
    tools: options.tools ?? new AgentToolRegistry(),
  });
  let host: AgentHost;
  const scheduleController = new ScheduledTaskHostController(
    (wake) => host.publishScheduleWake(wake),
    undefined,
    new FileScheduleWakeStore(join(options.dataDir, "schedule-pending-wakes.json")),
    new FileScheduleTaskStore(join(options.dataDir, "schedule-tasks.json")),
  );
  host = new AgentHost(runtime, providers, options.toolConfigurator, scheduleController);
  return {
    host,
    providers,
    runtime,
    store,
    scheduleController,
  };
}

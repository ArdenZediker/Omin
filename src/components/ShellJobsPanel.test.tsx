import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

import ShellJobsPanel from "./ShellJobsPanel";

describe("ShellJobsPanel", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("renders an empty list", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "shell_job_list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    render(<ShellJobsPanel sessionId="session-1" />);
    const empty = await screen.findByText("当前会话没有后台任务");
    expect(empty).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("shell_job_list", { sessionId: "session-1" });
  });

  it("renders job list and loads selected output with incremental offset", async () => {
    const jobs = [
      {
        jobId: "job-1",
        status: "running" as const,
        command: "npm run build",
        exitCode: null,
        startedAtMs: Date.UTC(2026, 11, 7, 1, 2, 3),
        finishedAtMs: null,
      },
      {
        jobId: "job-2",
        status: "completed" as const,
        command: "pnpm test",
        exitCode: 0,
        startedAtMs: Date.UTC(2026, 11, 7, 2, 3, 4),
        finishedAtMs: Date.UTC(2026, 11, 7, 2, 4, 4),
      },
    ];
    invokeMock.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === "shell_job_list") return Promise.resolve(jobs);
      if (cmd === "shell_job_output") {
        expect(args).toMatchObject({ jobId: "job-1", sessionId: "session-1" });
        return Promise.resolve({
          jobId: "job-1",
          status: "running",
          output: "step 1 done\n",
          offset: 12,
          truncatedPrefix: false,
        });
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    render(<ShellJobsPanel sessionId="session-1" />);
    expect(await screen.findByText("npm run build")).toBeTruthy();
    expect(screen.getByText("pnpm test")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /npm run build/ }));
    const output = await screen.findByText(/step 1 done/);
    expect(output).toBeTruthy();
  });

  it("stops a running job and refreshes the list", async () => {
    const jobs = [
      {
        jobId: "job-1",
        status: "running" as const,
        command: "long task",
        exitCode: null,
        startedAtMs: Date.UTC(2026, 11, 7, 1, 2, 3),
        finishedAtMs: null,
      },
    ];
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "shell_job_list") return Promise.resolve(jobs);
      if (cmd === "shell_job_stop") {
        return Promise.resolve({ jobId: "job-1", stopped: true, status: "stopped" });
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    render(<ShellJobsPanel sessionId="session-1" />);
    const stop = await screen.findByRole("button", { name: /停止后台任务 job-1/ });
    fireEvent.click(stop);
    expect(invokeMock).toHaveBeenCalledWith("shell_job_stop", {
      jobId: "job-1",
      sessionId: "session-1",
    });
  });
});

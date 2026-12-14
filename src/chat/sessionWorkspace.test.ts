import { describe, expect, it } from "vitest";
import { getDefaultWorkspacePath, setDataRootPath } from "./storage";
import { resolveSessionWorkspace } from "./sessionWorkspace";

describe("resolveSessionWorkspace", () => {
  it("prefers the durable session workspace over the project", () => {
    expect(resolveSessionWorkspace({
      sessionId: "s1",
      session: { id: "s1", projectId: "p1", workspacePath: "D:/session" },
      sessionProject: { id: "p1", workspacePath: "D:/project" },
      activeProject: { id: "p2", workspacePath: "D:/active" },
      defaultWorkspacePath: "D:/default",
    })).toBe("D:/session");
  });

  it("uses the session project, not the currently active project", () => {
    expect(resolveSessionWorkspace({
      sessionId: "s1",
      session: { id: "s1", projectId: "p1" },
      sessionProject: { id: "p1", workspacePath: "D:/project" },
      activeProject: { id: "p2", workspacePath: "D:/active" },
    })).toBe("D:/project");
  });

  it("falls back to the app default workspace", () => {
    expect(resolveSessionWorkspace({
      defaultWorkspacePath: "D:/default",
    })).toBe("D:/default");
    try {
      setDataRootPath("C:/OmniData");
      expect(resolveSessionWorkspace({})).toBe("C:/OmniData/default-workspace");
      expect(getDefaultWorkspacePath()).toBe("C:/OmniData/default-workspace");
    } finally {
      setDataRootPath("");
    }
  });
});

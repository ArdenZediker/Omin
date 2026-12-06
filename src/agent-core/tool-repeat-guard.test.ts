import { describe, expect, it } from "vitest";
import { REPEAT_CALL_LIMIT, ToolRepeatGuard } from "./tool-repeat-guard";

describe("ToolRepeatGuard", () => {
  it("requires consecutive calls with the same arguments and unchanged results", () => {
    const guard = new ToolRepeatGuard();
    const call = [{ name: "read_file", arguments: '{"path":"a.md","line":1}' }];

    expect(guard.shouldStop(call)).toBe(false);
    expect(guard.record(call, [{ content: "first" }])).toBe(false);
    expect(guard.record(call, [{ content: "second" }])).toBe(false);
    expect(guard.shouldStop(call)).toBe(false);
    expect(guard.record(call, [{ content: "second" }])).toBe(true);
    expect(guard.shouldStop([{ name: "read_file", arguments: '{"line":1,"path":"a.md"}' }])).toBe(true);
    expect(REPEAT_CALL_LIMIT).toBe(3);
  });

  it("resets after a different call and exempts status polling", () => {
    const guard = new ToolRepeatGuard();
    const call = [{ name: "agent", arguments: '{"action":"message","runId":"run-1","message":"continue"}' }];
    guard.record(call, [{ content: "accepted" }]);
    expect(guard.record(call, [{ content: "accepted" }])).toBe(true);
    expect(guard.shouldStop([{ name: "agent", arguments: '{"action":"status","runId":"run-1"}' }])).toBe(false);
    expect(guard.record([{ name: "read_file", arguments: "{}" }], [{ content: "different" }])).toBe(false);
    expect(guard.shouldStop(call)).toBe(false);
  });

  it("tracks repeated calls individually when a batch also contains other work", () => {
    const guard = new ToolRepeatGuard();
    const repeat = { name: "read_file", arguments: '{"path":"a.md"}' };
    const varying = (index: number) => ({ name: "read_file", arguments: JSON.stringify({ path: `${index}.md` }) });

    guard.record([repeat, varying(1)], [{ content: "same" }, { content: "one" }]);
    guard.record([repeat, varying(2)], [{ content: "same" }, { content: "two" }]);
    expect(guard.shouldStop([repeat, varying(3)])).toBe(true);
  });
});

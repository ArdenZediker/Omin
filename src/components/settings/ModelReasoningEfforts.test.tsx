import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import ModelReasoningEfforts from "./ModelReasoningEfforts";
import type { ReasoningEfforts } from "../../adapters/reasoningEfforts";

function Editor() {
  const [value, setValue] = useState<ReasoningEfforts>();
  return <><ModelReasoningEfforts value={value} onChange={setValue} position={1} protocol="openai" /><output data-testid="config">{JSON.stringify(value) ?? "inherit"}</output></>;
}

describe("ModelReasoningEfforts", () => {
  it("creates editable mappings, prevents duplicates and clears the override", () => {
    render(<Editor />);
    fireEvent.click(screen.getByRole("switch", { name: "自定义推理等级 1" }));
    expect(screen.getByTestId("config").textContent).toBe('{"low":"low","medium":"medium","high":"high"}');
    fireEvent.click(screen.getByRole("button", { name: "添加档位" }));
    fireEvent.change(screen.getByLabelText("模型 1 xhigh API 参数值"), { target: { value: "ultra" } });
    fireEvent.change(screen.getByLabelText("模型 1 档位 4"), { target: { value: "max" } });
    expect(screen.getByLabelText("模型 1 max API 参数值")).toHaveValue("ultra");
    expect(screen.getByLabelText("模型 1 档位 4").querySelector('option[value="low"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "模型 1 删除档位 medium" }));
    expect(screen.queryByLabelText("模型 1 medium API 参数值")).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "自定义推理等级 1" }));
    expect(screen.getByTestId("config").textContent).toBe("inherit");
  });
});

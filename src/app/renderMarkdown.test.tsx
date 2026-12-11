import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./renderMarkdown";

describe("renderMarkdown", () => {
  it("renders structured Markdown blocks and GFM tables as semantic elements", () => {
    const { container } = render(
      <div className="markdown-body">{renderMarkdown(`# Heading\n\nParagraph with **emphasis** and [link](https://example.com).\n\n1. First\n   1. Nested\n\n> Quoted\n\n| Name | State |\n| --- | --- |\n| Omni | Ready |\n\n- [x] Done\n\n---`)}</div>,
    );

    expect(screen.getByRole("heading", { name: "Heading", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "link" })).toHaveAttribute("href", "https://example.com");
    expect(container.querySelector("ol ol li")?.textContent).toBe("Nested");
    expect(screen.getByText("Quoted").closest("blockquote")).not.toBeNull();
    expect(container.querySelector(".markdown-body__table-scroll table")).not.toBeNull();
    expect(screen.getByText("Omni")).toBeInTheDocument();
    expect(container.querySelector('input[type="checkbox"][checked]')).not.toBeNull();
    expect(container.querySelector("hr")).not.toBeNull();
  });

  it("treats raw HTML supplied in Markdown as inert text", () => {
    const { container } = render(<div>{renderMarkdown("<script>alert(1)</script>Visible text")}</div>);

    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>Visible text");
  });
});

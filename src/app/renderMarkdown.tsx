import type { ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const components: Components = {
  table: ({ children, node: _node, ...props }) => (
    <div className="markdown-body__table-scroll" tabIndex={0} aria-label="数据表格，可横向滚动">
      <table {...props}>{children}</table>
    </div>
  ),
};

export function renderMarkdown(text: string): ReactNode {
  return (
    <Markdown remarkPlugins={[remarkGfm]} components={components}>
      {text}
    </Markdown>
  );
}

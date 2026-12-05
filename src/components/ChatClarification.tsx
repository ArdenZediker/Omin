import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Pencil, X } from "lucide-react";
import {
  clarificationStore,
  MAX_CUSTOM_ANSWER,
  type ClarificationAnswer,
  type PendingClarification,
} from "../chat/clarification";

export default function ChatClarification({ request }: { request: PendingClarification }) {
  const [page, setPage] = useState(0);
  const [answers, setAnswers] = useState<ClarificationAnswer[]>(() =>
    request.questions.map(({ id }) => ({ id, selected: [] })));
  const [customOpen, setCustomOpen] = useState<number[]>([]);
  const questionId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const customField = useRef<HTMLTextAreaElement>(null);
  const questionBody = useRef<HTMLDivElement>(null);
  const question = request.questions[page];
  const answer = answers[page];
  const hasOptions = question.options.length > 0;
  const showCustom = !hasOptions || customOpen.includes(page);
  const hasAnswer = Boolean(answer.selected.length || answer.custom?.trim());
  const isLast = page === request.questions.length - 1;

  useEffect(() => {
    if (questionBody.current) questionBody.current.scrollTop = 0;
    heading.current?.focus({ preventScroll: true });
  }, [page]);

  const update = (next: ClarificationAnswer) => {
    setAnswers((previous) => previous.map((entry, index) => index === page ? next : entry));
  };

  const advance = (skip: boolean) => {
    if (!skip && !hasAnswer && !answer.skipped) return;
    const next = skip
      ? answers.map((entry, index) => index === page ? { id: entry.id, selected: [], skipped: true as const } : entry)
      : answers;
    if (skip) {
      setAnswers(next);
      setCustomOpen((previous) => previous.filter((index) => index !== page));
    }
    if (!isLast) {
      setPage(page + 1);
    } else {
      const missing = next.findIndex((entry) => !entry.skipped && !entry.selected.length && !entry.custom?.trim());
      if (missing !== -1) setPage(missing);
      else clarificationStore.answer(request, next);
    }
  };

  return (
    <form className="chat-clarification" aria-labelledby={questionId} onSubmit={(event) => {
      event.preventDefault();
      advance(false);
    }}>
      <header className="chat-clarification__header">
        <h3 ref={heading} id={questionId} tabIndex={-1}>{question.question}</h3>
        <button type="button" className="chat-clarification__icon" title="取消追问" aria-label="取消追问" onClick={() => clarificationStore.cancel(request)}>
          <X size={15} aria-hidden="true" />
        </button>
      </header>
      <div className="chat-clarification__body" ref={questionBody}>
        {question.options.map(({ label, description }, index) => {
          const selected = answer.selected.includes(label);
          return (
            <button type="button" key={label} className="chat-clarification__option" aria-pressed={selected} onClick={() => {
              if (!question.multiSelect) setCustomOpen((previous) => previous.filter((entry) => entry !== page));
              update({
                id: question.id,
                selected: selected ? answer.selected.filter((entry) => entry !== label) : question.multiSelect ? [...answer.selected, label] : [label],
                ...(question.multiSelect && answer.custom ? { custom: answer.custom } : {}),
              });
            }}>
              <span className="chat-clarification__mark" aria-hidden="true">{selected ? <Check size={12} /> : index + 1}</span>
              <span className="chat-clarification__option-copy">
                <strong>{label}</strong>{description && <span>{description}</span>}
              </span>
            </button>
          );
        })}
        {showCustom ? (
          <textarea
            ref={customField}
            className="chat-clarification__custom"
            aria-label="输入你的回答"
            placeholder="输入你的回答"
            rows={2}
            maxLength={MAX_CUSTOM_ANSWER}
            value={answer.custom ?? ""}
            onChange={(event) => update({ id: question.id, selected: question.multiSelect ? answer.selected : [], custom: event.target.value })}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              advance(false);
            }}
          />
        ) : (
          <button type="button" className="chat-clarification__option chat-clarification__option--custom" onClick={() => {
            setCustomOpen((previous) => [...previous, page]);
            if (!question.multiSelect) update({ id: question.id, selected: [] });
            requestAnimationFrame(() => customField.current?.focus());
          }}>
            <span className="chat-clarification__mark"><Pencil size={12} aria-hidden="true" /></span>
            输入你的回答
          </button>
        )}
      </div>
      <footer className="chat-clarification__footer">
        {request.questions.length > 1 && (
          <div className="chat-clarification__pager" aria-label="题目进度">
            <button type="button" className="chat-clarification__icon" aria-label="上一题" title="上一题" disabled={page === 0} onClick={() => setPage(page - 1)}><ChevronLeft size={15} /></button>
            <span aria-live="polite">{page + 1} / {request.questions.length}</span>
            <button type="button" className="chat-clarification__icon" aria-label="向后查看一题" title="向后查看一题" disabled={isLast} onClick={() => setPage(page + 1)}><ChevronRight size={15} /></button>
          </div>
        )}
        <div className="chat-clarification__actions">
          <button type="button" className="chat-clarification__action" onClick={() => advance(true)}>跳过</button>
          <button type="submit" className="chat-clarification__action chat-clarification__action--primary" disabled={!hasAnswer && !answer.skipped}>
            {isLast ? "提交回答" : "下一题"}
          </button>
        </div>
      </footer>
    </form>
  );
}

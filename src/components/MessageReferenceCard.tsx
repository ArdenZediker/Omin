import { CornerUpLeft, Quote, X } from "lucide-react";
import { getMessageReferenceAnchor, type SessionMessageReference } from "../chat/sessionMessageReference";

export default function MessageReferenceCard({ reference, currentSessionId, onJump, onRemove }: {
  reference: SessionMessageReference;
  currentSessionId?: string | null;
  onJump?: (anchor: string) => void;
  onRemove?: (anchor: string) => void;
}) {
  const anchor = getMessageReferenceAnchor(reference);
  const label = reference.role === "user" ? "引用我的提问" : "引用助手回复";
  const source = reference.sessionId === currentSessionId ? "当前对话" : reference.sessionTitle;
  const content = <>
    <span className="message-reference-card__header">
      <Quote size={14} strokeWidth={1.8} aria-hidden="true" />
      <span className="message-reference-card__label">{label}</span>
      <span className="message-reference-card__source" title={source}>{source}</span>
      {onJump && <CornerUpLeft size={14} strokeWidth={1.8} aria-hidden="true" />}
    </span>
    <span className="message-reference-card__excerpt" title={reference.excerpt}>{reference.excerpt}</span>
  </>;
  return (
    <div className="message-reference-card">
      {onJump ? (
        <button
          type="button"
          className="message-reference-card__content"
          title="定位到原消息"
          aria-label={`定位原消息：${reference.excerpt}`}
          onClick={() => onJump(anchor)}
        >{content}</button>
      ) : <div className="message-reference-card__content">{content}</div>}
      {onRemove && (
        <button
          type="button"
          className="message-reference-card__remove"
          title="移除这条消息引用"
          aria-label="移除历史消息引用"
          onClick={() => onRemove(anchor)}
        ><X size={14} strokeWidth={1.8} /></button>
      )}
    </div>
  );
}

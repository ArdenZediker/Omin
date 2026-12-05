import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, ShieldAlert, ShieldCheck } from "lucide-react";
import {
  getPendingConfirmation,
  resolveConfirmation,
  subscribeConfirmation,
  type ConfirmationView,
  type RiskLevel,
} from "../chat/confirmationGate";
import { useDialogFocus } from "../hooks/useDialogFocus";

const RISK_META: Record<RiskLevel, { label: string; tone: string }> = {
  read: { label: "读取操作", tone: "read" },
  irreversible: { label: "不可逆操作", tone: "irreversible" },
  destructive: { label: "破坏性操作", tone: "destructive" },
  write: { label: "写入操作", tone: "write" },
};

/**
 * 全局危险操作确认弹窗。
 *
 * 挂在 App 根，订阅 confirmationGate 的待确认请求：任何来源（AI 工具调用、
 * 用户点击删除）发起的危险操作都会在这里拍板，执行层拿不到批准就不会动手。
 */
export function ConfirmationDialog() {
  const [pending, setPending] = useState<ConfirmationView | null>(() => getPendingConfirmation());
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogFocus(dialogRef, Boolean(pending));

  useEffect(() => subscribeConfirmation(setPending), []);

  useEffect(() => {
    if (!pending) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        resolveConfirmation(pending.id, false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pending]);

  if (!pending) return null;

  const risk = RISK_META[pending.riskLevel];
  const isSevere = pending.riskLevel === "irreversible";
  // 会话临时授权：仅低风险类别（写入/读取）提供「本次会话不再询问」；
  // destructive / irreversible（删除、推送等）永远逐次确认。
  const grantable = pending.canGrantForSession;

  return createPortal(
    <div
      className="omni-confirm-overlay"
      onClick={() => resolveConfirmation(pending.id, false)}
      role="presentation"
    >
      <div
        ref={dialogRef}
        className={`omni-confirm-dialog confirm-dialog confirm-dialog--${risk.tone}`}
        onClick={(event) => event.stopPropagation()}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-summary"
        tabIndex={-1}
      >
        <div className="confirm-dialog__header">
          <span className="confirm-dialog__icon" aria-hidden="true">
            {isSevere ? <ShieldAlert size={16} strokeWidth={1.8} /> : <AlertTriangle size={16} strokeWidth={1.8} />}
          </span>
          <div className="confirm-dialog__heading">
            <h3 className="omni-confirm-dialog__title" id="confirm-dialog-title">
              {pending.title}
            </h3>
            <span className={`confirm-dialog__badge confirm-dialog__badge--${risk.tone}`}>{risk.label}</span>
          </div>
        </div>

        <div className="confirm-dialog__body">
          <p className="confirm-dialog__summary" id="confirm-dialog-summary">
            {pending.summary}
          </p>

          {pending.details.length > 0 && (
            <div className="confirm-dialog__section">
              <span className="confirm-dialog__section-title">本次参数</span>
              <dl className="confirm-dialog__details">
                {pending.details.map((detail) => (
                  <div className="confirm-dialog__detail-row" key={detail.label}>
                    <dt>{detail.label}</dt>
                    <dd>{detail.value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          {pending.plan && (
            <section className="confirm-dialog__plan" aria-label="待审阅计划">
              <h4>执行计划</h4>
              <pre>{pending.plan}</pre>
            </section>
          )}

          {pending.targets.length > 0 && (
            <div className="confirm-dialog__section">
              <span className="confirm-dialog__section-title">影响对象</span>
              <ul className="confirm-dialog__targets">
                {pending.targets.map((target) => (
                  <li key={target}>{target}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="confirm-dialog__warning">
            <AlertTriangle size={13} strokeWidth={1.8} />
            <span>{pending.warning}</span>
          </div>
        </div>

        <div className="omni-confirm-dialog__actions confirm-dialog__actions">
          <button
            type="button"
            className="omni-confirm-dialog__button"
            onClick={() => resolveConfirmation(pending.id, false)}
            data-dialog-initial-focus
          >
            <span>取消</span>
          </button>
          {grantable ? (
            <button
              type="button"
              className="omni-confirm-dialog__button omni-confirm-dialog__button--grant"
              onClick={() => resolveConfirmation(pending.id, true, true)}
              title="仅当前对话、当前工作区的相同操作免确认"
            >
              <ShieldCheck size={14} strokeWidth={1.8} />
              <span>本操作不再询问</span>
            </button>
          ) : null}
          <button
            type="button"
            className={`omni-confirm-dialog__button ${isSevere ? "omni-confirm-dialog__button--danger" : "omni-confirm-dialog__button--primary"}`}
            onClick={() => resolveConfirmation(pending.id, true)}
          >
            <Check size={14} strokeWidth={1.8} />
            <span>{pending.confirmLabel ?? "确认执行"}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

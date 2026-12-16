import type { ReactNode } from "react";
import type { BasicSettings } from "../../app/types";
import OmniSelect from "../ui/OmniSelect";
import OmniSwitch from "../ui/OmniSwitch";
import CompactChatEntriesSection from "./CompactChatEntriesSection";

type Props = {
  basicSettings: BasicSettings;
  onUpdateBasicSettings: (patch: Partial<BasicSettings>) => void;
};

function Field({ label, children, rowClassName }: { label: string; children: ReactNode; rowClassName?: string }) {
  return (
    <div className={`omni-settings-form-row grid grid-cols-[120px_1fr] gap-4${rowClassName ? ` ${rowClassName}` : ""}`}>
      <label className="omni-settings-label pt-2 text-right text-sm">{label}</label>
      {children}
    </div>
  );
}

function Action({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="omni-settings-form-row grid grid-cols-[120px_1fr] gap-4">
      <span className="omni-settings-label pt-1 text-right text-sm">{label}</span>
      <div className="flex items-center gap-3">{children}</div>
    </div>
  );
}

export default function FloatingWindowSettingsSection({ basicSettings, onUpdateBasicSettings }: Props) {
  return (
    <>
      <section className="omni-settings-group" aria-labelledby="floating-window-heading">
        <div className="omni-settings-group__heading">
          <h3 id="floating-window-heading" className="omni-settings-title">悬浮与窗口</h3>
        </div>
        <Action label="开机自启">
          <OmniSwitch
            checked={basicSettings.autoLaunch}
            onChange={(checked) => onUpdateBasicSettings({ autoLaunch: checked })}
            ariaLabel="开机自启"
          />
        </Action>
        <Field label="最小化方式" rowClassName="omni-floating-window-row--right">
          <OmniSelect
            value={basicSettings.minimizeBehavior}
            onChange={(value) => onUpdateBasicSettings({ minimizeBehavior: value as BasicSettings["minimizeBehavior"] })}
            ariaLabel="最小化方式"
            options={[
              { value: "taskbar", label: "最小化到任务栏" },
              { value: "compact", label: "收起到悬浮球" },
            ]}
          />
        </Field>
        <Field label="打开主窗口" rowClassName="omni-floating-window-row--right">
          <OmniSelect
            value={basicSettings.mainWindowPositionMode}
            onChange={(value) => onUpdateBasicSettings({ mainWindowPositionMode: value as BasicSettings["mainWindowPositionMode"] })}
            ariaLabel="打开主窗口位置"
            options={[
              { value: "center", label: "居中" },
              { value: "remember", label: "记住上次位置" },
            ]}
          />
        </Field>
        <Action label="悬浮球">
          <OmniSwitch
            checked={basicSettings.showCompactBall}
            onChange={(checked) => onUpdateBasicSettings({ showCompactBall: checked })}
            ariaLabel="显示悬浮球"
          />
        </Action>
        <Action label="鼠标随航">
          <OmniSwitch
            checked={basicSettings.followCursorScreen}
            onChange={(checked) => onUpdateBasicSettings({ followCursorScreen: checked })}
            ariaLabel="鼠标随航"
          />
        </Action>
      </section>

      <section className="omni-settings-group" aria-labelledby="floating-window-size-heading">
        <div className="omni-settings-group__heading">
          <h3 id="floating-window-size-heading" className="omni-settings-title">主窗口默认尺寸</h3>
        </div>
        <Field label="主界面尺寸" rowClassName="omni-floating-window-row--right">
          <div className="omni-floating-window-size-controls">
            <input
              type="number"
              min="640"
              max="1800"
              value={basicSettings.mainWindowWidth}
              onChange={(event) => onUpdateBasicSettings({ mainWindowWidth: Number(event.target.value) || 640 })}
              className="omni-knowledge-model-input omni-floating-window-size-input h-9 rounded-[8px] px-3 text-sm"
              aria-label="主窗口默认宽度"
            />
            <span className="omni-settings-muted text-xs">×</span>
            <input
              type="number"
              min="480"
              max="1400"
              value={basicSettings.mainWindowHeight}
              onChange={(event) => onUpdateBasicSettings({ mainWindowHeight: Number(event.target.value) || 480 })}
              className="omni-knowledge-model-input omni-floating-window-size-input h-9 rounded-[8px] px-3 text-sm"
              aria-label="主窗口默认高度"
            />
            <span className="omni-settings-muted text-xs">宽 × 高</span>
          </div>
        </Field>
      </section>

      <CompactChatEntriesSection
        basicSettings={basicSettings}
        onUpdateBasicSettings={onUpdateBasicSettings}
      />
    </>
  );
}

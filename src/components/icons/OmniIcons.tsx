// Omni 图标适配层：统一控制默认线宽，并对容易显得“AI 生成”的图标做语义替换。
import { forwardRef, type CSSProperties } from "react";
import {
  Shapes,
  UserCog,
  UsersRound,
  type LucideIcon,
} from "lucide-react";

export type OmniIconProps = {
  size?: number | string;
  strokeWidth?: number | string;
  className?: string;
  style?: CSSProperties;
  "aria-hidden"?: boolean | "true" | "false";
};

const BASE_STROKE_WIDTH = 1.8;

function withDefaults(Icon: LucideIcon, fallbackStrokeWidth = BASE_STROKE_WIDTH) {
  const OmniIcon = forwardRef<SVGSVGElement, OmniIconProps>(function OmniIcon({
    size,
    strokeWidth = fallbackStrokeWidth,
    className,
    style,
    "aria-hidden": ariaHidden = true,
  }, ref) {
    const CurrentIcon = Icon;
    return (
      <CurrentIcon
        ref={ref}
        size={size}
        strokeWidth={strokeWidth}
        className={className}
        style={style}
        aria-hidden={ariaHidden}
      />
    );
  });
  OmniIcon.displayName = `Omni(${Icon.displayName ?? Icon.name})`;
  return OmniIcon;
}

/** 专家：不使用机器人形象，用“可配置的执行者”表达。 */
export const ExpertIcon = withDefaults(UserCog);

/** 技能：用结构化能力表达，避免“魔法棒”。 */
export const SkillIcon = withDefaults(Shapes);

/** 专家团：保留群体语义。 */
export const ExpertTeamIcon = withDefaults(UsersRound);

/** 多模态/智能推荐：用结构组合表达，避免“星光闪烁”。 */
export const CapabilityIcon = withDefaults(Shapes);

/** 推理：用“分层阅读”表达，避免字面大脑。 */
export const ReasoningIcon = withDefaults(Shapes);

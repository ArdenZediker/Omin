// Omni 自有线性图标：24 网格、1.8 视觉线宽、圆角端点，避免泛 AI 图标语义。
import { forwardRef, type ForwardRefExoticComponent, type ReactNode, type RefAttributes, type SVGProps } from "react";

export type OmniIconProps = Omit<SVGProps<SVGSVGElement>, "strokeWidth"> & {
  size?: number | string;
  strokeWidth?: number | string;
};

type OmniSvgIconComponent = ForwardRefExoticComponent<OmniIconProps & RefAttributes<SVGSVGElement>>;

function createOmniIcon(name: string, title: string, geometry: ReactNode): OmniSvgIconComponent {
  const OmniIcon = forwardRef<SVGSVGElement, OmniIconProps>(function OmniIcon(
    {
      size = 24,
      strokeWidth = 1.8,
      className,
      style,
      "aria-hidden": ariaHidden = true,
      ...rest
    },
    ref,
  ) {
    return (
      <svg
        ref={ref}
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        style={style}
        aria-hidden={ariaHidden}
        role={ariaHidden ? undefined : "img"}
        {...rest}
      >
        <title>{title}</title>
        {geometry}
      </svg>
    );
  });
  OmniIcon.displayName = `Omni${name}`;
  return OmniIcon;
}

/** 专家：中心配置点 + 外框执行边界，避免机器人形象。 */
export const ExpertIcon = createOmniIcon("Expert", "Expert", (
  <>
    <rect x="3.5" y="5.5" width="17" height="13" rx="4" />
    <circle cx="12" cy="12" r="2.6" />
    <path d="M8 18.5v1.8M16 18.5v1.8" />
  </>
));

/** 技能：三个模块拼合，表达结构化能力，避免魔法棒。 */
export const SkillIcon = createOmniIcon("Skill", "Skill", (
  <>
    <rect x="3.5" y="3.5" width="7.2" height="7.2" rx="2.1" />
    <circle cx="16.4" cy="7.1" r="3.4" />
    <rect x="10.5" y="13.2" width="10" height="7.3" rx="2.2" />
  </>
));

/** 专家团：三个人形轮廓重叠，保留群体语义。 */
export const ExpertTeamIcon = createOmniIcon("ExpertTeam", "Expert team", (
  <>
    <circle cx="8.2" cy="8.8" r="2.9" />
    <circle cx="15.8" cy="8.8" r="2.9" />
    <path d="M4 18.2c0-2.5 1.9-4.1 4.2-4.1 1 0 1.9.3 2.6.8" />
    <path d="M20 18.2c0-2.5-1.9-4.1-4.2-4.1-1 0-1.9.3-2.6.8" />
    <path d="M9.2 20c.7.6 1.7.9 2.8.9s2.1-.3 2.8-.9" />
  </>
));

/** 能力/多模态：三角与方圆组合，表达结构组合而非星光。 */
export const CapabilityIcon = createOmniIcon("Capability", "Capability", (
  <>
    <path d="M12 3.4l3.1 5.4H8.9z" />
    <rect x="4.2" y="12.4" width="6.4" height="6.4" rx="2" />
    <circle cx="17.1" cy="15.6" r="3.2" />
  </>
));

/** 推理：层叠读面，避免字面大脑。 */
export const ReasoningIcon = createOmniIcon("Reasoning", "Reasoning", (
  <>
    <rect x="3.8" y="4.5" width="16.4" height="15" rx="4" />
    <path d="M8 9.3h8M8 12.6h5.6M8 15.9h3.2" />
  </>
));

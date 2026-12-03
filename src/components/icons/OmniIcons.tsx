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

/** 专家：专家档案卡：头像、肩部轮廓与能力行，避免机器人形象。 */
export const ExpertIcon = createOmniIcon("Expert", "Expert", (
  <>
    <rect x="3.5" y="4.5" width="17" height="15" rx="4" />
    <circle cx="9.7" cy="10.2" r="2.4" />
    <path d="M6.4 16.5c.5-1.7 1.7-2.7 3.3-2.7s2.8 1 3.3 2.7" />
    <path d="M15.7 9.5h2.6M15.7 13h2.6" />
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

/** 专家团：前后两个成员轮廓重叠，保留群体语义。 */
export const ExpertTeamIcon = createOmniIcon("ExpertTeam", "Expert team", (
  <>
    <circle cx="15.5" cy="9" r="2.7" />
    <path d="M11.8 18.8c.5-2.8 1.9-4.4 3.7-4.4s3.2 1.6 3.7 4.4" />
    <circle cx="8.6" cy="10.3" r="3.1" />
    <path d="M3.7 19.6c.6-3.2 2.4-5.1 4.9-5.1 1.4 0 2.6.6 3.5 1.6" />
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

/** 全部文件：四个对齐的文件格，缩小时仍能区分内容总览。 */
export const FileGridIcon = createOmniIcon("FileGrid", "All files", (
  <>
    <rect x="4" y="4" width="7" height="7" rx="1.5" />
    <rect x="13" y="4" width="7" height="7" rx="1.5" />
    <rect x="4" y="13" width="7" height="7" rx="1.5" />
    <rect x="13" y="13" width="7" height="7" rx="1.5" />
  </>
));

/** 文档：折角纸页与正文线，避免小尺寸下图形挤成一团。 */
export const DocumentIcon = createOmniIcon("Document", "Document", (
  <>
    <path d="M7 3.8h7l4 4v12.4H7a2 2 0 0 1-2-2V5.8a2 2 0 0 1 2-2Z" />
    <path d="M14 4v4h4M8.5 12h6M8.5 15.5h6" />
  </>
));

/** 图片：相片画框配日光和山线。 */
export const ImageFileIcon = createOmniIcon("ImageFile", "Image", (
  <>
    <rect x="3.8" y="4.5" width="16.4" height="15" rx="2.8" />
    <circle cx="9" cy="9.5" r="1.5" />
    <path d="m5.8 17 4.5-4.5 2.7 2.5 2.1-2 3.2 3.5" />
  </>
));

/** 音频：独立声道与波形，避免只用麦克风表示内容文件。 */
export const AudioFileIcon = createOmniIcon("AudioFile", "Audio", (
  <>
    <rect x="4" y="3.8" width="16" height="16.4" rx="3" />
    <path d="M8 12v.1m2-2.5v5m2-7v9m2-7v5m2-2.5v.1" />
  </>
));

/** 视频：胶片画框与播放符号组合。 */
export const VideoFileIcon = createOmniIcon("VideoFile", "Video", (
  <>
    <rect x="3.8" y="4.5" width="16.4" height="15" rx="2.8" />
    <path d="m10 8.8 5.3 3.2-5.3 3.2z" />
  </>
));

/** 知识库：摊开的双页书，与用户提供的参考图保持一致。 */
export const KnowledgeBaseIcon = createOmniIcon("KnowledgeBase", "Knowledge base", (
  <>
    <path d="M12 7v14M3 18V5a2 2 0 0 1 2-2c4 0 7 2 7 4 0-2 3-4 7-4a2 2 0 0 1 2 2v13" />
    <path d="M3 18a2 2 0 0 1 2-2c4 0 7 2 7 5 0-3 3-5 7-5a2 2 0 0 1 2 2" />
  </>
));

/** 窗口最小化：底部短横线，保持窗口控制语义。 */
export const WindowMinimizeIcon = createOmniIcon("WindowMinimize", "Minimize window", (
  <path d="M7 16.5h10" />
));

/** 窗口最大化：四角取景框，比外扩箭头更稳定。 */
export const WindowMaximizeIcon = createOmniIcon("WindowMaximize", "Maximize window", (
  <>
    <path d="M8.2 5.4H5.4v2.8" />
    <path d="M15.8 5.4h2.8v2.8" />
    <path d="M8.2 18.6H5.4v-2.8" />
    <path d="M15.8 18.6h2.8v-2.8" />
  </>
));

/** 窗口还原：外框加小窗轮廓，区分最大化态。 */
export const WindowRestoreIcon = createOmniIcon("WindowRestore", "Restore window", (
  <>
    <rect x="4.3" y="7.3" width="12.4" height="12.4" rx="2.6" />
    <path d="M9.5 4.3h7.6a2.6 2.6 0 0 1 2.6 2.6v7.6" />
  </>
));

/** 窗口关闭：短交叉线，降低默认图标的锐利感。 */
export const WindowCloseIcon = createOmniIcon("WindowClose", "Close window", (
  <path d="M8.4 8.4l7.2 7.2M15.6 8.4l-7.2 7.2" />
));

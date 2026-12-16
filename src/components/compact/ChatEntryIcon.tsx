import { useEffect, useState } from "react";
import { Link2 } from "lucide-react";
import type { ExternalChatEntry } from "../../app/types";
import { omniSmallIconSrc } from "../../app/constants";
import { resolveSiteIconUrls } from "../../app/siteIcon";
import anthropicLogoSrc from "@lobehub/icons-static-svg/icons/claude.svg?url";
import baichuanLogoSrc from "@lobehub/icons-static-svg/icons/baichuan.svg?url";
import chatgptLogoSrc from "@lobehub/icons-static-svg/icons/openai.svg?url";
import copilotLogoSrc from "@lobehub/icons-static-svg/icons/copilot.svg?url";
import deepseekLogoSrc from "@lobehub/icons-static-svg/icons/deepseek.svg?url";
import doubaoLogoSrc from "@lobehub/icons-static-svg/icons/doubao.svg?url";
import geminiLogoSrc from "@lobehub/icons-static-svg/icons/gemini.svg?url";
import iflytekcloudLogoSrc from "@lobehub/icons-static-svg/icons/iflytekcloud.svg?url";
import poeLogoSrc from "@lobehub/icons-static-svg/icons/poe.svg?url";
import qwenLogoSrc from "@lobehub/icons-static-svg/icons/qwen.svg?url";
import searchApiLogoSrc from "@lobehub/icons-static-svg/icons/searchapi.svg?url";
import sparkLogoSrc from "@lobehub/icons-static-svg/icons/spark.svg?url";
import yuanbaoLogoSrc from "@lobehub/icons-static-svg/icons/yuanbao.svg?url";
import zhipuLogoSrc from "@lobehub/icons-static-svg/icons/zhipu.svg?url";

const ICONS = {
  omni: omniSmallIconSrc,
  chatgpt: chatgptLogoSrc,
  claude: anthropicLogoSrc,
  gemini: geminiLogoSrc,
  deepseek: deepseekLogoSrc,
  copilot: copilotLogoSrc,
  poe: poeLogoSrc,
  spark: sparkLogoSrc,
  zhipu: zhipuLogoSrc,
  metaso: searchApiLogoSrc,
  baichuan: baichuanLogoSrc,
  qwen: qwenLogoSrc,
  yuanbao: yuanbaoLogoSrc,
  doubao: doubaoLogoSrc,
  iflytekcloud: iflytekcloudLogoSrc,
};

function WebsiteIcon({ url, className }: { url: string; className?: string }) {
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const sources = resolveSiteIconUrls(url);
  const source = sources[attempt];

  const tryNext = () => {
    setLoaded(false);
    setAttempt((current) => current + 1);
  };

  useEffect(() => {
    if (!source || loaded) return;
    const timer = window.setTimeout(() => setAttempt((current) => current + 1), 5000);
    return () => window.clearTimeout(timer);
  }, [source, loaded]);

  if (!source) return <Link2 className={className} aria-hidden="true" />;
  return (
    <span className={`omni-chat-entry-icon ${className ?? ""}`} aria-hidden="true">
      {!loaded && <Link2 className="omni-chat-entry-icon__image" />}
      <img
        key={source}
        src={source}
        alt=""
        className="omni-chat-entry-icon__image"
        style={{ visibility: loaded ? "visible" : "hidden" }}
        referrerPolicy="no-referrer"
        onLoad={() => setLoaded(true)}
        onError={tryNext}
      />
    </span>
  );
}

export default function ChatEntryIcon({ entry, className }: {
  entry: Pick<ExternalChatEntry, "icon" | "url">;
  className?: string;
}) {
  if (entry.icon !== "link") {
    return <img className={className} src={ICONS[entry.icon]} alt="" aria-hidden="true" />;
  }
  try {
    const url = new URL(entry.url ?? "");
    if (url.protocol === "https:" && !url.username && !url.password) {
      return <WebsiteIcon key={url.origin} url={url.toString()} className={className} />;
    }
  } catch {
    return <Link2 className={className} aria-hidden="true" />;
  }
  return <Link2 className={className} aria-hidden="true" />;
}

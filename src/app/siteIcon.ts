const WELL_KNOWN_ICON_PATHS = [
  "/favicon.ico",
  "/favicon.png",
  "/apple-touch-icon.png",
] as const;

const WELL_KNOWN_ICON_HOSTS = new Set([
  "chatgpt.com",
  "poe.com",
  "gemini.google.com",
  "copilot.microsoft.com",
  "claude.ai",
  "chat.deepseek.com",
  "chat.qwen.ai",
  "www.doubao.com",
]);

export function resolveSiteIconUrls(rawUrl: string): string[] {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.username || url.password) return [];
    const origin = url.origin;
    const paths = WELL_KNOWN_ICON_HOSTS.has(url.hostname)
      ? WELL_KNOWN_ICON_PATHS
      : ["/favicon.ico"];
    return paths.map((path) => `${origin}${path}`);
  } catch {
    return [];
  }
}

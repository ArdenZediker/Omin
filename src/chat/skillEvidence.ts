import type { SkillUsageRecord } from "../adapters/types";

/** FNV-1a 64-bit；仅用于证据指纹与版本比对，不承担安全摘要职责。 */
export function skillContentFingerprint(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(normalized)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * 目录可见证据：只证明这轮提示词注入了该技能，不把它当成已加载正文。
 * 空目录返回空数组；快问链路退回内联正文时由结果侧统一补 `loaded-by-model`。
 */
export function buildSkillCatalogEvidence(
  entries: readonly { id: string; version?: string; body: string }[],
): SkillUsageRecord[] {
  return entries.map((entry) => ({
    skillId: entry.id,
    state: "catalog-visible" as const,
    ...(entry.version?.trim() ? { version: entry.version.trim() } : {}),
    contentHash: skillContentFingerprint(entry.body),
  }));
}

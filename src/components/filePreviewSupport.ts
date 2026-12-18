/** 可交给 file-viewer（preset-office）内嵌预览的扩展名 */
const VIEWER_PREVIEW_EXTS = new Set([
  "pdf", "doc", "docx", "dot", "dotx", "dotm", "docm", "rtf", "odt",
  "xls", "xlsx", "xlsm", "xlsb", "ods",
  "ppt", "pptx", "pps", "ppsx", "pptm", "ppsm", "odp",
  "ofd",
]);

/** 该文件名是否能交给 file-viewer 内嵌预览 */
export function canPreviewWithViewer(title: string): boolean {
  const idx = title.lastIndexOf(".");
  const ext = idx >= 0 ? title.slice(idx + 1).toLowerCase() : "";
  return VIEWER_PREVIEW_EXTS.has(ext);
}

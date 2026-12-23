import { listManuals } from "./catalog.js";

const DOCS_HOST = "developer.d-robotics.cc";
const PREFIX_REDIRECTS = [
  ["/rdk_doc", "/rdk_x_doc"],
  ["/oe_llm_s600_doc", "/oe_llm_doc"],
] as const;

/**
 * Rspress publishes flat `.html` files and links pages with the suffix. The
 * gateway rewrites clean URLs to `.html` only when the last segment has no
 * dot, so a dotted slug such as `qwen2.5` must carry `.html` itself.
 */
export function rspressHtmlPath(pathname: string): string {
  if (/\.html?$/i.test(pathname)) return pathname;
  const last = pathname.split("/").pop() ?? "";
  return last.includes(".") ? `${pathname}.html` : pathname;
}

function isRspressManualPath(pathname: string): boolean {
  return listManuals().some(
    (manual) =>
      manual.indexKind === "rspress" &&
      (pathname === manual.basePath || pathname.startsWith(`${manual.basePath}/`)),
  );
}

export function canonicalizeDocUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== DOCS_HOST) return url;
    let changed = false;
    for (const [retired, current] of PREFIX_REDIRECTS) {
      if (parsed.pathname === retired || parsed.pathname.startsWith(`${retired}/`)) {
        parsed.pathname = `${current}${parsed.pathname.slice(retired.length)}`;
        changed = true;
        break;
      }
    }
    if (isRspressManualPath(parsed.pathname)) {
      const withHtml = rspressHtmlPath(parsed.pathname);
      if (withHtml !== parsed.pathname) {
        parsed.pathname = withHtml;
        changed = true;
      }
    }
    return changed ? parsed.toString() : url;
  } catch {
    return url;
  }
}

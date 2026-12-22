export const MAX_SKILL_BYTES = 1024 * 1024;

/** Bounded source read; never follows redirects or executes returned instructions. */
export async function fetchSkillText(url: string, accept = "text/plain"): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(), 15_000);
  try {
    const response = await fetch(url, {signal:controller.signal,redirect:"error",cache:"no-store",headers:{Accept:accept}});
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching Skill source`);
    if (Number(response.headers.get("content-length")) > MAX_SKILL_BYTES) {
      await response.body?.cancel();
      throw new Error("Skill source exceeds the 1 MiB limit");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Skill source response is empty");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const {done,value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_SKILL_BYTES) {
          await reader.cancel();
          throw new Error("Skill source exceeds the 1 MiB limit");
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    return Buffer.concat(chunks).toString("utf8");
  } finally { clearTimeout(timer); }
}

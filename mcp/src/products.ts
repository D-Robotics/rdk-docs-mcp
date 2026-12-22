export const EXACT_BOARDS = ["x3", "x5", "s100", "s100p", "s600", "ultra"] as const;
export type ExactBoard = typeof EXACT_BOARDS[number];
export type BoardId = Exclude<ExactBoard, "s100p" | "ultra">;

/** Only official manual routing groups variants. Never use family scope for artifacts or measured cases. */
export function manualBoard(board: ExactBoard): BoardId | undefined {
  if (board === "ultra") return undefined;
  return board === "s100p" ? "s100" : board;
}

function rollback(part: string): boolean {
  return (process.env.RDK_ABLATE ?? "")
    .split(",")
    .map((item) => item.trim())
    .includes(part);
}

/** Treat `_`, `-`, and path punctuation as spaces so `driver_development_x5` names x5. */
function loose(value: string): string {
  return value.replace(/[_./#+-]+/g, " ");
}

// Match discrete identifiers in names, paths and prose. Keep S100P whole when
// the suffix is separated by space, dash or underscore.
const BOARD_PATTERN = /(?<![a-z0-9])(?:rdk[\s_-]*)?(x3m?|x5|s100(?:[\s_-]*p)?|s600|ultra)(?![a-z0-9])/gi;
const SPACED_PATTERN = /(?<![a-z0-9])(?:rdk[\s_-]+)?(x3|x5|s100(?:[\s_-]*p)?|s600|ultra)(?![a-z0-9])/gi;

function parseBoards(text: string, found?: Set<ExactBoard>): string {
  const spaced = rollback("board_glued");
  let value = text.normalize("NFKC").replace(/\brdk[\s_-]+x[\s_-]+([35])\b/gi, "RDK X$1");
  if (!spaced) value = value.replace(/旭日\s*x?\s*3(?!\d)/gi, " x3");
  return value.replace(spaced ? SPACED_PATTERN : BOARD_PATTERN, (_, token: string) => {
    const id = token.toLowerCase().replace(/[\s_-]/g, "").replace(/^x3m$/, "x3");
    found?.add(id as ExactBoard);
    return " ";
  });
}

export function exactBoards(text: string): ExactBoard[] {
  const found = new Set<ExactBoard>();
  parseBoards(text, found);
  return [...found];
}

export function withoutBoards(text: string): string {
  return parseBoards(text).replace(/(?:^|\s)[_-]+|[_-]+(?=\s|$)/g, " ").trim();
}

/** The LLM manual's legacy ID is shared across variants. It cannot identify a target machine. */
export function exactManualScope(manual?: string): string | undefined {
  return /^(?:oe-llm-s100|s100-llm)$/i.test(manual?.trim() ?? "") ? undefined : manual;
}

export function mentionedBoards(query: string): BoardId[] {
  return [...new Set(exactBoards(query).map(manualBoard).filter(board => board !== undefined))];
}

export function soleBoard(query: string): BoardId | undefined {
  const boards = mentionedBoards(query);
  return boards.length === 1 ? boards[0] : undefined;
}

export function urlLooksLikeBoard(url: string, board: BoardId): boolean {
  const u = `${url}\n${loose(url)}`.toLowerCase();
  if (board === "x3") {
    return /rdk_x3|rdk\s*x3|\bx3\b|\/x3(?:_|\/|$)|hardware_introduction\/rdk_x3/.test(u);
  }
  if (board === "x5") {
    return /rdk_x5|rdk\s*x5|\bx5\b|\/x5(?:_|\/|$)|hardware_introduction\/rdk_x5|display_rdkx5/.test(u);
  }
  if (board === "s100") return /s100|rdk\s*s100/.test(u) && !/s600/.test(u);
  return /s600|rdk\s*s600/.test(u);
}

export type SkillErrorCode = "invalid_input" | "marketplace_unavailable" | "unknown_skill";

export class SkillError extends Error {
  readonly code: SkillErrorCode;

  constructor(code: SkillErrorCode, message: string) {
    super(message);
    this.name = "SkillError";
    this.code = code;
  }
}

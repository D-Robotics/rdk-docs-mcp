import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // No test may reach a real collector; the ones that exercise the upload
    // path inject their own config and outbox.
    env: { RDK_KNOWLEDGE_UPLOAD: "0" },
  },
});

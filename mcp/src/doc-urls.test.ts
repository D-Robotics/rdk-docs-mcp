import { describe, expect, it } from "vitest";
import { canonicalizeDocUrl } from "./doc-urls.js";

describe("canonicalizeDocUrl", () => {
  it("rewrites the retired /rdk_doc/ prefix onto /rdk_x_doc/", () => {
    expect(
      canonicalizeDocUrl("https://developer.d-robotics.cc/rdk_doc/Quick_start/hardware_introduction/rdk_x3"),
    ).toBe("https://developer.d-robotics.cc/rdk_x_doc/Quick_start/hardware_introduction/rdk_x3");
  });

  it("leaves current handbook urls unchanged", () => {
    const live = "https://developer.d-robotics.cc/rdk_s_doc/RDK";
    expect(canonicalizeDocUrl(live)).toBe(live);
  });

  it("rewrites retired S600 LLM URLs while preserving queries and anchors", () => {
    expect(canonicalizeDocUrl("https://developer.d-robotics.cc/oe_llm_s600_doc/guide/api?lang=zh#types"))
      .toBe("https://developer.d-robotics.cc/oe_llm_doc/guide/api?lang=zh#types");
  });

  it("adds .html to dotted Rspress routes whose clean URL is not served", () => {
    expect(canonicalizeDocUrl("https://developer.d-robotics.cc/oe_llm_s100p_doc/guide/benchmark/qwen2.5"))
      .toBe("https://developer.d-robotics.cc/oe_llm_s100p_doc/guide/benchmark/qwen2.5.html");
    expect(canonicalizeDocUrl("https://developer.d-robotics.cc/oe_llm_s100p_doc/en/guide/benchmark/qwen2.5_omni"))
      .toBe("https://developer.d-robotics.cc/oe_llm_s100p_doc/en/guide/benchmark/qwen2.5_omni.html");
  });

  it("keeps an Rspress .html URL unchanged", () => {
    const live = "https://developer.d-robotics.cc/oe_llm_s100p_doc/guide/benchmark/qwen2.5.html";
    expect(canonicalizeDocUrl(live)).toBe(live);
  });
});

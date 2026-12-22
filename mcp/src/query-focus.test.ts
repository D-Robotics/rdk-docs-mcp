import { describe, expect, it } from "vitest";
import { focusQuery } from "./query-focus.js";

describe("focusQuery", () => {
  it("keeps the board and the exception in a pasted traceback", () => {
    const query = focusQuery(
      [
        "X5 运行推理报错",
        "Traceback (most recent call last):",
        '  File "/home/dev/private/work/runner.py", line 43, in <module>',
        "2026-12-21T09:14:17.001Z ValueError: hrt_model_exec failed at 0xABCD0123",
      ].join("\n"),
    );
    expect(query).toContain("X5");
    expect(query).toContain("ValueError: hrt_model_exec failed");
    expect(query).not.toMatch(/private|0x|2026-|Traceback/);
    expect(focusQuery(query)).toEqual(query);
  });

  it("bounds noisy input while preserving late diagnostic terms", () => {
    const query = focusQuery(`S100\n${"debug...\n".repeat(600)}ImportError: hobot_dnn`);
    expect(query.length).toBeLessThanOrEqual(300);
    expect(query).toMatch(/S100.*hobot_dnn/);
  });

  it("relates concise symptoms to documented concepts without adding a board", () => {
    for (const [question, term] of [
      ["v4l2ctl 查看节点", "v4l2-ctl"],
      ["热点搜不到，wifi 连不上", "连接失败"],
      ["ssh 连不上了", "连接失败"],
      ["相机不出图", "无图像"],
      ["系统刷不进去 sd 卡", "烧录"],
      ["镜像写不进 eMMC，烧录失败", "烧录镜像"],
      ["电脑登到板子上", "远程登录"],
      ["E: The repository is not signed", "软件源"],
    ]) {
      const query = focusQuery(question);
      expect(query).toContain(term);
      expect(query).not.toMatch(/x[35]|s[16]00/i);
      expect(focusQuery(query)).toEqual(query);
    }
    for (const literal of ["hobot_dnn", "hb_mapper", "Node.js", "/dev/video0", "error -22", "0x8000"]) {
      expect(focusQuery(literal)).toBe(literal);
    }
  });
});

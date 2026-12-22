// Canonical task terms are local retrieval hints, never inferred hardware.
const phrases: [RegExp, string][] = [
  [/(?:网线|网口|以太网)\s*(?:来|直接|给板子|对外|进行)?\s*(?:供电|取电)|power over ethernet/i, "PoE 供电"],
  [/镜像.{0,8}(?:写不进|写不入|无法写入|写入失败|刷不进|烧录失败)/, "烧录镜像"],
  [
    /(?:重刷|刷|重装|安?装)(?:个|一下)?系统(?!依赖|软件|包|工具)|刷机|刷不进|刷不上|刷写|卡刷|系统.{0,8}(?:写不进|写不入)/,
    "烧录",
  ],
  [/开不了机|无法开机|不开机|开不起来/, "上电 无法启动"],
  [/(?:串口|uart).{0,12}乱码/i, "串口乱码 波特率"],
  [/(?:wi-?fi|无线).{0,12}搜不到|搜不到.{0,8}(?:wi-?fi|热点)/i, "Wi-Fi 连接失败"],
  [/(?:网线|有线|网口).{0,12}上不了网/, "有线网络"],
  [/ssh.{0,10}登(?:录)?不上/i, "SSH 连接失败"],
  [/(?:从|用)?电脑.{0,6}登.{0,5}(?:板|设备)|远程登(?:上|到)/, "远程登录"],
  [
    /(?:ssh|wifi|wi-fi|蓝牙|无线网).{0,10}(?:连不上|连接不上|无法连)|(?:无法连接|连不上).{0,10}(?:ssh|wifi|wi-fi|蓝牙|无线网)/i,
    "连接失败",
  ],
  [
    /^(?!.*\bmipi\b).*(?:相机|摄像头|camera).{0,16}(?:黑屏|无图|没图|不出图|没(?:有)?画面|看不到画面|不出画面)/i,
    "摄像头无图像",
  ],
  [/(?:配置|接入|识别不到).{0,8}(?:相机|摄像头|camera)|(?:相机|摄像头|camera).{0,8}(?:配置|接入)/i, "摄像头使用"],
  [/(?:相机|摄像头|camera).{0,16}(?:掉帧|丢帧|跳帧|帧率低|frame drops?)/i, "摄像头 帧率"],
  [/\brepository\b.{0,80}\bnot signed\b/i, "apt 软件源 GPG 密钥"],
];

/** Local manual search terms only. This function is not a privacy filter. */
export function focusQuery(input: string): string {
  const raw = input.trim();
  let query = raw;
  if (/\n|traceback|error|failed|exception|报错/i.test(raw)) {
    query = raw
      .replace(
        /^[ \t]*(?:Traceback \(most recent call last\):|File "[^"\n]+", line \d+.*|at [^\n(]+\([^\n]+:\d+:\d+\))[ \t]*$/gim,
        " ",
      )
      .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?Z?\b/g, " ")
      .replace(/\/(?:home|Users|private|tmp)\/[^\s'"]+|\b0x[\da-f]{8,}\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  query = query.replace(/\bv4l2ctl\b/gi, "v4l2-ctl");
  for (const [pattern, term] of phrases) {
    if (pattern.test(query) && !query.includes(term)) query += ` ${term}`;
  }
  // A symptom often appears at the bottom of a traceback. Keep both the
  // introductory question and that last line, without ranking thousands of tokens.
  return query.length > 300 ? query.slice(0, 100) + " " + query.slice(-199) : query;
}

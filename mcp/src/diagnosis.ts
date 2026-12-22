/** Checks are inert suggestions. No user data, shell fragments or log content enter commands. */
type Check = { command?: string; inspect: string; expected: string; otherwise: string };
type Recipe = { category: string; matches: RegExp; checks: Check[] };

export function hasSymptom(query: string): boolean {
  query = query.replace(/能不能|可不可以/g, "");
  if (
    /乱码|开不了机|开不起来|不正常|登(?:录)?不上|没图|看不到画面|识别不到|搜不到|上不了网|(?:很|太|特别|非常)慢/.test(
      query,
    )
  )
    return true;
  if (/卡在|没(?:有)?数据|无数据|(?:掉|丢)(?:一|几|\d+)帧|import\s*不了|NO_PUBKEY|EXPKEYSIG/i.test(query)) return true;
  return /报错|故障|无法|不通|连不上|不开机|不能启动|不能用|失败|无响应|没反应|不出图|无图像?|黑屏|无画面|没(?:有)?(?:画面|输出)|无输出|丢帧|掉帧|跳帧|卡顿|超时|断连|掉线|崩溃|起不来|排查|排障|找不到|不可用|异常|未识别|打不开|诊断|拒绝连接|连接被拒|精度(?:下降|掉|丢失|不达标)|error\b|exception\b|traceback|failed|timeout|not found|no such file|no module named|permission denied|frame drops?|dropping frames|black screen|no image|troubleshoot|connection (?:refused|timed out)|no route/i.test(
    query,
  );
}

const recipes: Recipe[] = [
  {
    category: "host",
    matches: /\b(?:npx|npm|pnpm)\b/i,
    checks: [
      {
        inspect: "在启动工具的同一终端或客户端环境中核对 Node.js、包管理器路径和工作目录",
        expected: "能找到配置指定的可执行文件，并能解析目标包的命令入口",
        otherwise: "区分找不到启动器与找不到包内命令。核对 PATH、包名和当前目录是否与目标包同名",
      },
    ],
  },
  {
    category: "serial",
    matches: /串口|串行|uart|tty(?:USB|ACM)|serial port/i,
    checks: [
      {
        inspect: "在接收端检查串口设备",
        command: "ls -l /dev/serial/by-id/",
        expected: "找到对应转接器并确认用户有访问权限",
        otherwise: "核对转接器枚举、驱动和端口占用，缺少稳定别名时再查系统设备列表",
      },
      {
        inspect: "按目标板手册核对调试口与终端参数",
        expected: "启动时能读到连续日志",
        otherwise: "区分完全无输出与乱码，分别排查端口选择和波特率",
      },
    ],
  },
  {
    category: "packages",
    matches: /\bapt(?:-get)?\b|dpkg|no_pubkey|expkeysig|软件源/i,
    checks: [
      {
        inspect: "检查系统版本和软件源",
        command: "apt-cache policy",
        expected: "目标软件源、发行版和处理器架构相符",
        otherwise: "对照对应系统版本的源配置，检查首条仓库错误",
      },
      {
        inspect: "签名或证书异常时核对时钟",
        command: "date -u",
        expected: "系统时间准确",
        otherwise: "核实时钟同步与官方密钥来源，保留签名验证",
      },
    ],
  },
  {
    category: "python",
    matches: /ModuleNotFoundError|ImportError|No module named|模块.*找不到|无法导入|import\s*不了/i,
    checks: [
      {
        inspect: "在故障进程相同的解释器环境检查版本",
        command: "python3 -I -S --version",
        expected: "版本与应用及依赖支持的 Python 版本一致",
        otherwise: "先核对启动脚本、虚拟环境和解释器路径",
      },
      {
        inspect: "对照首条导入异常和已安装包清单",
        expected: "包、模块名和平台架构都匹配",
        otherwise: "按对应 SDK 的安装说明核对依赖，保留原环境",
      },
    ],
  },
  {
    category: "camera",
    matches: /相机|摄像|camera|v4l2|MIPI|\/dev\/video|视频采集/i,
    checks: [
      {
        inspect: "检查视频设备节点",
        command: "ls -l /dev/video*",
        expected: "使用 V4L2 时有目标设备且当前用户可读",
        otherwise: "核对相机接口、驱动和权限。非 V4L2 链路改查对应 SDK 的枚举结果",
      },
      {
        inspect: "比较采集端与推理端已有时间戳和帧计数",
        expected: "采集连续，推理能跟上输入",
        otherwise: "采集已丢帧先核对模式与带宽，只有推理落后时再看预处理、负载和队列",
      },
    ],
  },
  {
    category: "network",
    matches: /ssh|连接超时|拒绝连接|网络|网口|网线|上不了网|wi-?fi|以太网|connection (?:timed out|refused)|no route/i,
    checks: [
      {
        inspect: "核对板端网络地址",
        command: "ip -brief address",
        expected: "目标接口已启用且获得预期地址",
        otherwise: "先核对链路、网络配置及地址分配",
      },
      {
        inspect: "核对路由与监听服务",
        command: "ip route show",
        expected: "有返回客户端的路由",
        otherwise: "检查网段和网关。路由正常但连接被拒时核对服务监听端口",
      },
    ],
  },
  {
    category: "ros",
    matches: /\bt?ros2?\b|话题|topic|colcon|ament/i,
    checks: [
      {
        inspect: "检查两端 ROS 环境",
        command: "printenv ROS_DISTRO ROS_DOMAIN_ID",
        expected: "发行版和发现域符合配置，未显式设置的值按各自默认值核对",
        otherwise: "核对工作区、环境加载顺序和节点启动上下文",
      },
      {
        inspect: "比较发布端和订阅端的已有信息",
        expected: "话题、消息类型与 QoS 兼容",
        otherwise: "先区分发现失败与消息收不到",
      },
    ],
  },
  {
    category: "model",
    matches: /BPU|推理|模型|量化|hbm|hrt_model_exec|onnx|hobot_dnn|inference|yolo/i,
    checks: [
      {
        inspect: "比较制品目标板、编译工具链和板端运行时版本",
        expected: "均在同一兼容矩阵内",
        otherwise: "先找匹配的预编译制品，保留原模型与转换日志",
      },
      {
        inspect: "对照官方样例检查输入尺寸、布局、类型与预处理",
        expected: "已知输入的结果在容差内",
        otherwise: "先分离模型加载、预处理与后处理，再对比精度和端到端耗时",
      },
    ],
  },
  {
    category: "boot",
    matches: /黑屏|不开机|开不了机|开不起来|无法开机|启动|烧录|刷机|上电|boot|flash|供电/i,
    checks: [
      {
        inspect: "从已有启动日志定位最后成功阶段",
        expected: "可区分系统启动失败与显示无输出",
        otherwise: "核对板型、镜像校验值、启动介质与官方供电规格，保留原介质和日志",
      },
      {
        inspect: "若已可登录，检查当前内核和架构",
        command: "uname -rm",
        expected: "符合目标板镜像",
        otherwise: "对照目标板的镜像说明，先备份再考虑重刷",
      },
    ],
  },
];

const baseline: Check = {
  inspect: "找最早失败的步骤和第一条错误，记录最近一次成功时的差异",
  expected: "在相同输入下能稳定复现",
  otherwise: "缩小到一个组件，保留最小复现与脱敏日志",
};

/** Keep component and symptom together when the user rules out another cause. */
function activeIssue(text: string): string {
  const clauses = text
    .split(/[，,。；;\n]|但是|不过|而是|但/)
    .map((s) => s.trim())
    .filter(Boolean);
  const remaining = clauses.filter(
    (s) => !/(?:没(?:有)?问题|(?<!不)正常|没(?:有)?(?:掉帧|丢帧|黑屏|报错))了?$/.test(s),
  );
  const current = remaining.filter((s) => hasSymptom(s) && recipes.some((r) => r.matches.test(s)));
  return current.at(-1) ?? (remaining.join(" ") || text);
}

export function diagnose(text: string, environment?: string) {
  const issue = activeIssue(text);
  const recipe = recipes.find((item) => item.matches.test(issue));
  const host = /windows|macos|darwin/i.test([text, environment].join(" "));
  const checks = (recipe?.checks ?? [baseline]).map(({ command, ...check }) =>
    command && !host ? { ...check, command } : check,
  );
  return {
    category: recipe?.category ?? "general",
    checks,
    guidance: checks.some((check) => "command" in check)
      ? "先做第一项只读检查。命令仅适用于对应的 Linux 环境，工具不会执行。修正后用同一输入复测。"
      : "先核对第一项。根据实际结果选择下一步，修正后用同一输入复测。",
  };
}

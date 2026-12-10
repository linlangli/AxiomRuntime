import { getCliCommand } from "../registry.js";
import { promptText, terminalMenus } from "../prompts/prompt.js";
import { MenuCancelled, pick, type Entry, clean } from "./picker.js";
import {
  accounts,
  backupSettings,
  claudeSettings,
  codexOptions,
  pricing,
  selectModel,
  selectProvider,
} from "./settings.js";
import { exposure, credentials, ssh, deploy, verifyService } from "./services.js";
import { browse, usageOverview } from "./records.js";
import { choice, confirm, required } from "./forms.js";
import { readCodexChatGptModels } from "../../core/integrations/codex-provider-config.js";
import { basename } from "node:path";
import { writeLog } from "../../core/logs/log-service.js";

type Task = { label: string; run: () => Promise<void>; keywords?: string };
type Section = { label: string; detail: string; tasks: Task[] };
function run(name: string, ...args: string[]) {
  const command = getCliCommand(name);
  if (!command) throw new Error("未注册的操作：" + name);
  return command.run(args);
}
const task = (label: string, run: Task["run"], keywords?: string): Task => ({ label, run, keywords });
const cmd = (label: string, name: string, ...args: string[]) =>
  task(label, () => run(name, ...args), [name, ...args].join(" "));
async function launch(tool: "claude" | "codex") {
  const modes =
    tool === "codex"
      ? ["ChatGPT 账号", "自动选择 Provider", "指定 Provider 和模型"]
      : ["自动选择 Provider", "指定 Provider 和模型"];
  const mode = await choice("启动 " + tool, modes);
  if (mode === "自动选择 Provider") return run("use", tool);
  if (mode === "ChatGPT 账号") {
    const models = await readCodexChatGptModels();
    const model = await pick("选择 ChatGPT 模型", [
      { label: "使用账号默认模型", value: "" },
      ...models.map((m) => ({ label: m.slug, value: m.slug })),
    ]);
    return run("use", "codex", "chatgpt", ...[model].filter(Boolean));
  }
  const name = await selectProvider(),
    model = await selectModel(name);
  return run("use", tool, ...(tool === "codex" ? ["--provider"] : []), name, model);
}

async function historyStorage() {
  const action = await pick("历史存储", [
    { label: "查看状态", value: "status" },
    { label: "备份数据库", value: "backup" },
    { label: "迁移到 SQLite", value: "migrate" },
    { label: "从备份恢复", value: "restore" },
    { label: "回滚到 JSON 存储", value: "rollback" },
  ]);
  if (action === "status" || action === "backup") return run("history", action);
  const file = action === "restore" ? [await required("SQLite 备份文件路径")] : [];
  await confirm("确认已停止所有 Runtime 写入进程，并执行所选存储变更？");
  return run("history", action, ...file, "--yes");
}

export const sections: Section[] = [
  {
    label: "开始工作",
    detail: "Codex、Claude Code、生成图片与恢复会话",
    tasks: [
      task("启动 Codex CLI", () => launch("codex"), "chatgpt use"),
      task("启动 Claude Code", () => launch("claude"), "use"),
      cmd("继续上次使用的工具", "last"),
      cmd("恢复历史会话", "session"),
      cmd("生成图片或用参考图改图", "image"),
      task("恢复已生成的图片", async () => run("image", "recover", await required("图片恢复记录路径"))),
      cmd("生成项目上下文", "context", "--print"),
    ],
  },
  {
    label: "模型与账号",
    detail: "Provider、模型目录、ChatGPT 账号与工具配置",
    tasks: [
      cmd("查看 Provider 列表", "provider", "list"),
      cmd("添加 Provider", "add"),
      cmd("编辑 Provider", "provider", "edit"),
      cmd("删除 Provider", "provider", "delete"),
      cmd("探测模型目录", "models"),
      cmd("检查 Provider 连接", "check"),
      task("管理 ChatGPT 额外账号", accounts, "codex login 登录"),
      cmd("切换 Codex 登录方式、模型或代理", "set", "codex"),
      task("查看与修改 Codex 参数", codexOptions, "推理 沙箱 审批"),
      task("配置 Claude Code 默认模型与权限", claudeSettings),
      cmd("管理 Codex 统一网关", "codex-gateway"),
      cmd("配置 Runtime 或 Provider 代理", "proxy"),
      task("配置故障自动切换", async () => {
        const v = await choice("故障自动切换", ["查看状态", "开启", "关闭"]);
        await run("failover", ...(v === "查看状态" ? [] : [v === "开启" ? "on" : "off"]));
      }),
    ],
  },
  {
    label: "用量与运行记录",
    detail: "Token、调用详情、会话报告和数据导出",
    tasks: [
      task("查看 Token 用量概览", usageOverview),
      task("用量流水与导出", () => browse("usage"), "CSV JSON token"),
      task("调用记录与详情", () => browse("calls")),
      task("浏览系统日志", () => browse("logs")),
      cmd("列出最近会话", "session", "list"),
      cmd("查看会话报告", "report", "--print"),
      task("按 Trace ID 查看调用链", async () =>
        run("log", "--print", "--trace", await required("Trace ID")),
      ),
      task("管理模型定价", pricing),
    ],
  },
  {
    label: "Telegram 消息接入",
    detail: "创建机器人、配置工作目录、启动与排障",
    tasks: [
      cmd("查看机器人列表", "telegram", "list"),
      cmd("添加机器人", "telegram", "add"),
      cmd("编辑工作目录、登录方式和模型", "telegram", "edit"),
      cmd("启动、停止、查看日志与诊断", "telegram"),
      cmd("查看所有机器人状态", "telegram", "status", "--all"),
      cmd("删除机器人", "telegram", "delete"),
    ],
  },
  {
    label: "API 与部署",
    detail: "后台服务、能力开放、访问凭证、SSH 与 HTTPS",
    tasks: [
      ...[
        ["查看 API 服务状态", "status"],
        ["启动 API 服务", "start"],
        ["停止 API 服务", "stop"],
        ["重启 API 服务", "restart"],
        ["开启 API 服务自启", "enable"],
        ["关闭 API 服务自启", "disable"],
      ].map(([label, action]) => cmd(label!, "server", action!)),
      task("配置服务开放范围", exposure),
      task("管理调用凭证与额度", credentials),
      task("验证接口与发送请求", verifyService, "playground"),
      task("SSH 隧道与主机认证", ssh),
      task("预览与执行 HTTPS 部署", deploy),
    ],
  },
  {
    label: "维护与诊断",
    detail: "初始化、健康检查、配置快照与历史存储",
    tasks: [
      cmd("初始化 Runtime", "setup"),
      cmd("查看 Provider 健康状态", "status"),
      cmd("本地诊断（只读）", "doctor", "--local", "--no-fix"),
      cmd("深度诊断与修复", "doctor", "--deep"),
      cmd("配置或测试记忆向量模型", "memory"),
      task("备份或恢复受管配置", backupSettings),
      task("历史数据库迁移、备份与恢复", historyStorage),
      task("Provider 凭据存储", async () => {
        const op = await choice("Provider 凭据存储", ["查看状态", "迁入系统钥匙串", "回滚为明文"]);
        if (op === "回滚为明文") await confirm("导出 Provider 密钥和快照为明文？");
        await run(
          "secrets",
          op === "查看状态" ? "status" : op === "迁入系统钥匙串" ? "migrate" : "rollback",
          ...(op === "回滚为明文" ? ["--yes"] : []),
        );
      }),
      task("清除会话历史", async () => {
        await confirm("清除全部会话记录？");
        await run("session", "clear");
      }),
      cmd("查看版本", "version"),
    ],
  },
];

type Destination = Task | Section | "exit";
export async function runTerminalConsole() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(
      "AxiomRuntime · 请在交互终端中运行 ai 或 ai tui。\n" +
        sections.map((s) => s.label + "  ·  " + s.detail).join("\n"),
    );
    return;
  }
  await terminalMenus.run(true, async () => {
    const root: Entry<Destination>[] = [
      ...sections.map((s) => ({ ...s, preview: s.tasks.map((t) => t.label), value: s })),
      { label: "退出", value: "exit" },
    ];
    const all = sections.flatMap((s) =>
      s.tasks.map((t) => ({
        label: t.label,
        value: t,
        detail: s.label,
        keywords: [t.keywords, s.label].join(" "),
      })),
    );
    let section: Section | undefined, previous: Destination | undefined;
    while (true) {
      let selected: Destination;
      try {
        selected = section
          ? await pick<Destination>(
              section.label,
              [...section.tasks.map((t) => ({ ...t, value: t })), { label: "← 返回首页", value: "exit" }],
              previous,
            )
          : await pick<Destination>("控制台  /  " + basename(process.cwd()), root, previous, all);
      } catch (e) {
        if (!(e instanceof MenuCancelled)) throw e;
        selected = "exit";
      }
      if (selected === "exit") {
        if (!section) return;
        previous = section;
        section = undefined;
        continue;
      }
      if ("tasks" in selected) {
        section = selected;
        previous = undefined;
        continue;
      }
      previous = selected;
      section = sections.find((s) => s.tasks.includes(selected));
      console.log("\n◆ " + selected.label + "\n");
      const exitCode = process.exitCode;
      try {
        await writeLog({ category: "usage", action: "tui_action", message: selected.label });
        await selected.run();
      } catch (e) {
        if (e instanceof MenuCancelled) continue;
        console.error(clean(e instanceof Error ? e.message : String(e)));
      } finally {
        process.exitCode = exitCode;
      }
      try {
        await promptText("按回车返回");
      } catch (e) {
        if (!(e instanceof MenuCancelled)) throw e;
      }
    }
  });
}

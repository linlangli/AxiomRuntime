import { listProviders, discoverProviderModels } from "../../core/providers/provider-service.js";
import { getClaudeSettings, applyClaudeSettings } from "../../core/web/claude-settings.js";
import { readCodexConfigSummary } from "../../core/web/dashboard-service.js";
import {
  listChatAccounts,
  loginChatAccount,
  readChatAccountQuota,
  removeChatAccount,
} from "../../core/integrations/codex-accounts.js";
import { loadRuntimeConfig } from "../../core/config/runtime-config.js";
import { setCodexOptions } from "../../core/integrations/codex-provider-config.js";
import {
  createSettingsBackup,
  listSettingsBackups,
  applyLocalSettings,
} from "../../core/web/local-settings.js";
import { readModelPricing, removeModelPrice, upsertModelPrice } from "../../core/usage/pricing.js";
import { promptText } from "../prompts/prompt.js";
import { choice, confirm, required, show } from "./forms.js";
import { MenuCancelled, pick } from "./picker.js";

export async function selectProvider() {
  const items = await listProviders();
  if (!items.length) throw new Error("还没有 Provider，请先选择「添加 Provider」。");
  return pick(
    "选择 Provider",
    items.map((p) => ({ label: p.name, value: p.name, detail: p.model })),
  );
}

export async function selectModel(name: string) {
  let models: string[] = [];
  try {
    models = (await discoverProviderModels(name)).models;
  } catch {
    console.log("暂时无法探测模型，可以手动填写模型名。");
  }
  const model = await pick("选择模型", [
    ...models.map((m) => ({ label: m, value: m })),
    { label: "手动输入模型", value: "" },
  ]);
  return model || required("模型名称");
}

export async function claudeSettings() {
  const current = await getClaudeSettings();
  const action = await choice("Claude Code 配置", [
    "查看配置",
    "选择 Provider 和模型",
    "清除自定义 Provider",
  ]);
  if (action === "查看配置") {
    show({
      文件: current.path,
      模型: current.model,
      Haiku: current.defaultHaikuModel,
      Sonnet: current.defaultSonnetModel,
      Opus: current.defaultOpusModel,
      权限: current.permissionMode || "default",
    });
    return;
  }
  if (action === "清除自定义 Provider") {
    await confirm("清除 Claude Code 的自定义 Provider？");
    show((await applyClaudeSettings({ action: "clear" })).effect);
    return;
  }
  const provider = await selectProvider(),
    model = await selectModel(provider);
  const input: Record<string, unknown> = { provider, model };
  for (const [key, label] of [
    ["defaultHaikuModel", "Haiku"],
    ["defaultSonnetModel", "Sonnet"],
    ["defaultOpusModel", "Opus"],
  ] as const) {
    const value = await promptText(`${label} 别名（回车保留，- 清空）`);
    if (value) input[key] = value === "-" ? "" : value;
  }
  const permission = await choice("权限模式", [
    "保留当前",
    "default",
    "acceptEdits",
    "plan",
    "dontAsk",
    "bypassPermissions",
  ]);
  if (permission !== "保留当前") input.permissionMode = permission;
  await confirm(`保存 Claude Code 配置 · ${provider} / ${model} · ${permission}？`);
  show((await applyClaudeSettings(input)).effect);
}

export async function codexOptions() {
  const state = await readCodexConfigSummary();
  show({
    文件: state.configPath,
    登录方式: state.authMode,
    账号: state.accountEmail,
    Provider: state.providerName,
    模型: state.model,
    推理强度: state.reasoningEffort,
    沙箱: state.sandboxMode,
    审批: state.approvalPolicy,
  });
  const fields = [
    {
      label: "推理强度",
      value: "model_reasoning_effort",
      options: ["", "minimal", "low", "medium", "high", "xhigh"],
    },
    {
      label: "沙箱模式",
      value: "sandbox_mode",
      options: ["", "read-only", "workspace-write", "danger-full-access"],
    },
    { label: "审批策略", value: "approval_policy", options: ["", "on-request", "on-failure", "never"] },
  ];
  const field = await pick("查看或修改 Codex 参数", [
    { label: "保留当前配置", value: -1 },
    ...fields.map((f, i) => ({
      label:
        f.label + " · " + ([state.reasoningEffort, state.sandboxMode, state.approvalPolicy][i] || "默认"),
      value: i,
    })),
  ]);
  if (field < 0) return;
  const item = fields[field]!,
    value = await choice(item.label, item.options);
  await confirm(`设置${item.label}为 ${value || "默认"}，并应用到 Codex？`);
  show(await setCodexOptions({ [item.value]: value }));
}

export async function accounts() {
  const list = await listChatAccounts();
  const entries = [
    ...list.map((account) => ({
      label: account.label,
      value: account,
      detail: account.available ? "打开账号操作" : "需要重新授权",
    })),
    { label: "添加账号", value: null },
  ];
  let previous: (typeof list)[number] | undefined;
  while (true) {
    const account = await pick("ChatGPT 额外账号", entries, previous);
    if (!account) return authorizeAccount();
    previous = account;

    let action;
    try {
      action = await choice(account.label, ["查看余额", "重新授权", "移除账号"] as const);
    } catch (error) {
      if (!(error instanceof MenuCancelled)) throw error;
      continue;
    }

    if (action === "重新授权") return authorizeAccount(account);
    if (action === "查看余额") {
      if (account.available) await showAccountQuota(account.id);
      else show("该账号需要重新授权。请先选择「重新授权」，然后查看余额。");
      return;
    }

    await confirm(`从网关移除 ${account.label}？`);
    await removeChatAccount(account.id);
    show("账号已移除");
    return;
  }
}

async function authorizeAccount(account?: { id: string; label: string }) {
  const config = await loadRuntimeConfig();
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  try {
    const target = account ? account.label : "目标账号";
    show(`请在官方授权页登录 ${target}。按 Ctrl+C 取消等待。`);
    await loginChatAccount(config.proxyUrl ?? null, controller.signal, show, account?.id);
    show("账号授权已保存");
  } finally {
    process.off("SIGINT", abort);
  }
}

async function showAccountQuota(id: string) {
  const config = await loadRuntimeConfig();
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  try {
    show("正在查询 Codex 额度…");
    const quota = await readChatAccountQuota(id, config.proxyUrl ?? null, controller.signal);
    show(quota.label);
    if (quota.ordinaryUsageAllowed === false) show("当前无法使用套餐内额度。");
    if (!quota.limits.length) show("Codex 暂未提供该账号的额度窗口。");
    for (const limit of quota.limits) {
      show(limit.name);
      for (const window of limit.windows) {
        const slot = window.slot === "primary" ? "主要窗口" : "次要窗口";
        const minutes = window.durationMinutes;
        const duration = minutes === null ? slot : minutes % 1440 === 0
          ? `${minutes / 1440} 天窗口` : minutes % 60 === 0 ? `${minutes / 60} 小时窗口` : `${minutes} 分钟窗口`;
        const reset = window.resetsAt === null ? "重置时间未知"
          : `重置于 ${new Date(window.resetsAt * 1000).toLocaleString("zh-CN", { timeZoneName: "short" })}`;
        const percent = window.remainingPercent.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
        show(`  ${duration} · 剩余 ${percent}% · ${reset}`);
      }
    }
  } finally {
    process.off("SIGINT", abort);
  }
}

export async function backupSettings() {
  const backups = await listSettingsBackups();
  const id = await pick("配置快照", [
    { label: "创建当前配置的快照", value: "new" },
    ...backups.map((b) => ({ label: b.createdAt, value: b.id, detail: "恢复此快照" })),
  ]);
  if (id === "new") show(await createSettingsBackup());
  else {
    await confirm("使用所选快照恢复受管配置？");
    show(await applyLocalSettings({ action: "restore", id }));
  }
}

export async function pricing() {
  const prices = await readModelPricing();
  const key = await pick("模型价格 · USD / 百万 Token", [
    { label: "设置模型单价", value: "" },
    ...Object.entries(prices).map(([key, p]) => ({
      label: key,
      value: key,
      detail: `输入 ${p.inputPerMillionUsd} · 输出 ${p.outputPerMillionUsd}`,
    })),
  ]);
  if (key) {
    const name =
      (await listProviders())
        .map((p) => p.name)
        .filter((n) => key.startsWith(n + "/"))
        .sort((a, b) => b.length - a.length)[0] ?? key.split("/")[0]!;
    await confirm(`移除 ${key} 的本地定价？`);
    await createSettingsBackup();
    await removeModelPrice(name, key.slice(name.length + 1));
    return;
  }
  const provider = await selectProvider(),
    model = await selectModel(provider);
  const amount = async (label: string) => {
    const n = Number(await required(label));
    if (!Number.isFinite(n) || n < 0) throw new Error("价格必须是非负数。");
    return n;
  };
  const inputPerMillionUsd = await amount("输入单价"),
    outputPerMillionUsd = await amount("输出单价");
  const cache = await promptText("缓存读取单价（可留空）");
  if (cache && (!Number.isFinite(Number(cache)) || Number(cache) < 0)) throw new Error("缓存单价无效。");
  await confirm(`保存 ${provider} / ${model} 的价格？`);
  await createSettingsBackup();
  await upsertModelPrice(provider, model, {
    inputPerMillionUsd,
    outputPerMillionUsd,
    ...(cache ? { cacheReadPerMillionUsd: Number(cache) } : {}),
  });
  show("定价已保存");
}

import { ensureDesktopCertificateTrust } from "../../core/integrations/codex-desktop-tls.js";
import { readProviders } from "../../core/config/providers-store.js";
import { setDesktopGatewayProvider } from "../../core/integrations/codex-desktop.js";
import { listDesktopClaudeModels, scanDesktopClaudeModels, verifyDesktopClaudeModel } from "../../core/integrations/codex-desktop-claude-verification.js";
import { createDesktopGatewayService } from "../../server/codex-desktop-service.js";
import { promptConfirm, promptSelect } from "../prompts/prompt.js";

const usage = "Usage: ai codex-gateway [start|setup-tls|off|status|provider <list|on <name>|off <name>|models <name>|scan-claude <name>|verify-claude <name> [model]>]";

async function printClaudeCatalog(name: string, refresh = false) {
  const catalog = await listDesktopClaudeModels(name, refresh);
  if (catalog.catalogWarning) console.log(catalog.catalogWarning);
  if (!catalog.models.length) console.log("未发现候选 Claude 模型。");
  for (const item of catalog.models) console.log(`${item.model}\t${item.verified ? "已验证" : "未验证"}`);
}

async function scanClaude(name: string, confirm: boolean) {
  const catalog = await listDesktopClaudeModels(name, true);
  if (catalog.catalogWarning) console.log(catalog.catalogWarning);
  const candidates = catalog.models.filter(item => !item.verified).map(item => item.model);
  if (!candidates.length) {
    console.log(catalog.models.length ? "目录中的 Claude 模型均已验证。" : "未发现候选 Claude 模型。");
    return;
  }
  const detail = `扫描 ${candidates.length} 个未验证的 Claude 模型，最多发送 ${candidates.length * 2} 次真实请求（可能计费）`;
  if (confirm && !await promptConfirm(`${detail}，继续？`)) return;
  console.log(`${detail}。`);
  for (const result of await scanDesktopClaudeModels(name, candidates)) {
    const labels = { verified: "已验证", skipped: "已有验证", failed: "未通过", unknown: "待确认" };
    console.log(`${result.model}：${labels[result.status]}${result.message ? ` · ${result.message}` : ""}`);
  }
}

export async function runCodexGatewayCommand(args: string[]) {
  if (!args.length) {
    if (!process.stdin.isTTY) throw new Error(usage);
    const action = await promptSelect("Codex 统一网关", [
      { label: "启动并启用统一网关", value: "start" },
      { label: "关闭网关，切回原生", value: "off" },
      { label: "查看状态", value: "status" },
      { label: "管理第三方 Provider", value: "provider" },
      { label: "选择并验证 Claude 模型", value: "claude" },
      { label: "刷新目录并扫描未验证的 Claude 模型", value: "scan-claude" },
      { label: "刷新 Claude 目录并查看验证状态（不调用模型）", value: "models" },
      { label: "返回", value: "cancel" }
    ]);
    if (action === "cancel") return;
    if (action !== "provider" && action !== "claude" && action !== "scan-claude" && action !== "models") return runCodexGatewayCommand([action]);
    const providers = await readProviders();
    if (!providers.length) { console.log("尚未配置 Provider。"); return; }
    const index = await promptSelect(action === "provider" ? "选择 Provider，切换其网关接入状态" : "选择 Provider", [
      ...providers.map((provider, position) => ({ label: `${provider.name} · ${provider.codexDesktop ? "已接入" : "未接入"}`, value: position })),
      { label: "取消", value: -1 }
    ]);
    if (index === -1) return;
    const provider = providers[index]!;
    if (action === "provider") return runCodexGatewayCommand(["provider", provider.codexDesktop ? "off" : "on", provider.name]);
    if (action === "scan-claude") return scanClaude(provider.name, true);
    if (action === "models") return printClaudeCatalog(provider.name, true);
    const catalog = await listDesktopClaudeModels(provider.name);
    if (catalog.catalogWarning) console.log(catalog.catalogWarning);
    if (!catalog.models.length) { console.log("没有缓存的 Claude 模型，请先从菜单刷新目录。"); return; }
    const selected = await promptSelect("选择 Claude 模型", [
      ...catalog.models.map((item, position) => ({ label: `${item.model} · ${item.verified ? "已验证" : "未验证"}`, value: position })),
      { label: "取消", value: -1 }
    ]);
    if (selected === -1 || !await promptConfirm("验证最多发送两次真实请求（可能计费），继续？")) return;
    return runCodexGatewayCommand(["provider", "verify-claude", provider.name, catalog.models[selected]!.model]);
  }

  const [action, subcommand, name] = args;
  if (action === "setup-tls" && args.length === 1) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("请在 macOS 交互终端中运行证书配置。");
    if (await configureTls()) console.log("本机 HTTPS 证书已通过 macOS 信任验证。");
    return;
  }
  if (action === "status" && args.length === 1) {
    const { enabled, providerId, running, logPath } = await createDesktopGatewayService().status();
    console.log(`Codex 已保存的路由：${enabled ? "统一网关" : providerId === "openai" ? "原生 OpenAI" : providerId}（不代表桌面已重载）`);
    console.log(`网关后台服务：${running === true ? "运行中" : running === false ? "未运行" : "状态未知"}。日志：${logPath}`);
    return;
  }
  if (action === "off" && args.length === 1) {
    await createDesktopGatewayService().off();
    console.log("统一网关已关闭，已停止托管的后台服务；其他自定义 Provider 不变。请完全退出并重开 Codex，再新建聊天。");
    return;
  }
  if (action === "provider" && subcommand === "list" && args.length === 2) {
    for (const provider of await readProviders()) console.log(`${provider.name}\t${provider.codexDesktop ? "已接入" : "未接入"}`);
    return;
  }
  if (action === "provider" && subcommand === "models" && name && args.length === 3) return printClaudeCatalog(name);
  if (action === "provider" && subcommand === "scan-claude" && name && args.length === 3) return scanClaude(name, process.stdin.isTTY === true);
  if (action === "provider" && subcommand === "verify-claude" && name && args.length <= 4) {
    const model = await verifyDesktopClaudeModel(name, args[3]);
    console.log(`${name} · ${model}：已验证流式回复和工具结果回传。Provider 启用时会列入网关目录。`);
    return;
  }
  if (action === "provider" && (subcommand === "on" || subcommand === "off") && name && args.length === 3) {
    await setDesktopGatewayProvider(name, subcommand === "on");
    console.log(`${name}：${subcommand === "on" ? "已接入" : "已移除"}；不改变 Codex 的默认路由。`);
    return;
  }
  if (action !== "start" || args.length !== 1) throw new Error(usage);

  if (process.stdin.isTTY && process.stdout.isTTY && !await configureTls()) return;
  await createDesktopGatewayService().start();
  console.log("统一网关已在后台运行，可以关闭终端。首次切换请完全退出并重开 Codex，再新建聊天；用 `ai codex-gateway off` 停止并切回原生。");
}


function configureTls() {
  return ensureDesktopCertificateTrust(async fingerprint => {
    console.log(`本机 HTTPS 证书 · 127.0.0.1\nSHA-256 ${fingerprint}`);
    return promptConfirm("在当前 macOS 用户的钥匙串中信任此证书？系统可能要求授权");
  });
}

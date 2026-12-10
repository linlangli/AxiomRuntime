import { readFile, stat, writeFile } from "node:fs/promises";
import { extname } from "node:path";
import { expandHomePath } from "../../core/config/paths.js";
import {
  checkServiceConnection,
  createServiceCredential,
  loadServiceExposure,
  revokeServiceCredential,
  rotateServiceCredential,
  saveServiceExposure,
  SERVICE_CAPABILITIES,
  type ServiceCapability,
} from "../../core/config/service-exposure.js";
import { createSettingsBackup } from "../../core/web/local-settings.js";
import { callService } from "../../core/web/service-playground.js";
import { createSshTunnelManager, loadSshTunnel } from "../../core/services/ssh-tunnel.js";
import { prepareSsh } from "../../core/services/ssh-setup.js";
import { previewDeployment, executeDeployment } from "../../core/services/remote-deployment.js";
import { writeLog } from "../../core/logs/log-service.js";
import { promptConfirm, promptText } from "../prompts/prompt.js";
import { choice, confirm, required, show } from "./forms.js";
import { pick } from "./picker.js";

async function capabilities(allowed: readonly ServiceCapability[], current: ServiceCapability[]) {
  const selected = new Set(current);
  while (true) {
    const items = SERVICE_CAPABILITIES.filter((item) => allowed.includes(item.id)).map((item) => ({
      label: (selected.has(item.id) ? "☑ " : "☐ ") + item.name,
      value: item.id as string,
    }));
    const action = await pick("选择开放能力", [...items, { label: "完成选择", value: "done" }]);
    if (action === "done") return [...selected];
    const id = action as ServiceCapability;
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
  }
}

export async function exposure() {
  const current = await loadServiceExposure();
  const mode = await pick(
    "部署方式",
    [
      { label: "本机反向代理", value: "local" },
      { label: "远程 SSH 隧道", value: "ssh" },
    ],
    current.connectionMode,
  );
  const url = await promptText("公网 HTTPS 地址（可留空）", { defaultValue: current.publicBaseUrl });
  const enabled = await capabilities(
    SERVICE_CAPABILITIES.map((c) => c.id),
    current.capabilities,
  );
  await confirm(`保存 ${mode} 接入，开放 ${enabled.join(", ") || "零项能力"}？`);
  if (mode === "local") {
    const state = await createSshTunnelManager().status();
    if (state.running || state.autostart) throw new Error("请先停止 SSH 隧道并关闭隧道自启。");
  }
  await createSettingsBackup();
  await saveServiceExposure({ connectionMode: mode, publicBaseUrl: url, capabilities: enabled });
  await writeLog({
    category: "provider",
    action: "tui_service_exposure_updated",
    message: "Service exposure updated.",
  });
  show("开放范围已保存");
}

export async function credentials() {
  const config = await loadServiceExposure();
  const id = await pick("访问凭证", [
    { label: "创建访问凭证", value: "new" },
    ...config.credentials.map((c) => ({ label: c.name, value: c.id, detail: c.capabilities.join(" · ") })),
  ]);
  if (id === "new") {
    const name = await required("凭证名称");
    const caps = await capabilities(config.capabilities, []);
    const policy: Record<string, unknown> = {};
    if (await promptConfirm("设置 Provider、模型、有效期或请求额度？")) {
      for (const [key, label] of [
        ["providers", "Provider"],
        ["models", "模型"],
      ]) {
        const raw = await promptText(label + " 白名单（逗号分隔，空为不限）");
        if (raw) policy[key] = raw.split(",").map((s) => s.trim());
      }
      for (const [key, label] of [
        ["requestsPerMinute", "每分钟请求数"],
        ["requestQuota", "总请求数"],
      ]) {
        const n = await promptText(label + "（空为不限）");
        if (n) policy[key] = Number(n);
      }
      policy.expiresAt = await promptText("到期日期和时间（空为不限）");
    }
    const result = await createServiceCredential(name, caps, policy);
    await credentialAudit("created", result.id);
    show("请保存此次显示的凭证：" + result.token);
    return;
  }
  const action = await choice("凭证操作", ["查看权限", "轮换凭证", "撤销凭证"]);
  const selected = config.credentials.find((c) => c.id === id)!;
  if (action === "查看权限") {
    show({ name: selected.name, capabilities: selected.capabilities, policy: selected.policy });
    return;
  }
  await confirm(`${action}「${selected.name}」？旧凭证会立即失效。`);
  if (action === "轮换凭证") {
    const result = await rotateServiceCredential(id);
    await credentialAudit("rotated", id);
    show("新凭证：" + result.token);
  } else {
    await revokeServiceCredential(id);
    await credentialAudit("revoked", id);
    show("凭证已撤销");
  }
}
function credentialAudit(action: string, id: string) {
  return writeLog({
    category: "provider",
    action: "tui_service_credential_" + action,
    message: "Scoped credential " + action,
    metadata: { credentialId: id },
  });
}

async function requestBody(cap: ServiceCapability): Promise<Record<string, unknown> | undefined> {
  if (cap === "models") return undefined;
  if (cap === "tools") return { name: await choice("注册工具", ["runtime.status", "providers.list"]) };
  if (cap === "agent") {
    const engine = await choice("执行引擎", ["codex", "claude"]);
    const provider = await promptText("Provider（可留空）");
    const model = await promptText("模型 ID（可留空）");
    return {
      engine,
      ...(provider && { provider }),
      ...(model && { model }),
      workspace_id: await promptText("隔离工作区 ID", { defaultValue: "terminal-playground" }),
      permission_mode: await choice("工作区权限", ["read_only", "workspace_write"]),
      prompt: await required("任务说明"),
    };
  }
  const model = await required("模型 ID");
  const input = await required(cap.startsWith("image") ? "图片描述或修改要求" : "输入内容");
  if (cap === "chat") return { model, messages: [{ role: "user", content: input }] };
  if (cap === "responses" || cap === "embeddings") return { model, input };
  const body: Record<string, unknown> = {
    model,
    prompt: input,
    n: 1,
    response_format: "b64_json",
    size: await promptText("图片尺寸", { defaultValue: "1024x1024" }),
  };
  if (cap === "image_edits") {
    const images: { type: string; data: string }[] = [];
    const types: Record<string, string> = {
      ".png": "image/png",
      ".webp": "image/webp",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
    };
    let total = 0;
    while (images.length < 8) {
      const path = expandHomePath(
        images.length ? await promptText("下一张参考图路径（回车完成）") : await required("参考图路径"),
      );
      if (!path) break;
      const type = types[extname(path).toLowerCase()];
      const file = await stat(path);
      total += file.size;
      if (!file.isFile() || !type || file.size > 20 * 1024 * 1024 || total > 40 * 1024 * 1024)
        throw new Error("请选择 PNG、JPEG 或 WebP 文件，单张 ≤20 MiB，合计 ≤40 MiB。");
      images.push({ type, data: (await readFile(path)).toString("base64") });
    }
    body.images = images;
  }
  return body;
}

export async function verifyService() {
  const target = await pick("测试目标", [
    { label: "本机 API", value: "local" },
    { label: "公网 HTTPS", value: "public" },
  ]);
  if ((await choice("验证方式", ["连通性检查", "使用凭证调用接口"])) === "连通性检查") {
    show(await checkServiceConnection(target === "public" ? target : "upstream"));
    return;
  }
  const enabled = (await loadServiceExposure()).capabilities;
  const options = SERVICE_CAPABILITIES.filter((c) => enabled.includes(c.id));
  if (!options.length) throw new Error("请先配置服务开放范围。");
  const cap = await pick(
    "调用能力",
    options.map((c) => ({ label: c.name, value: c })),
  );
  const token = await required("访问凭证", true);
  const body = await requestBody(cap.id);
  await confirm(`向 ${target} 发送 ${cap.method} ${cap.path}？`);
  const result = await callService({ target, token, capability: cap.id, body });
  if (result.ok && cap.id.startsWith("image")) {
    show(`HTTP ${result.status} · ${result.durationMs} ms`);
    const payload = result.result as { data: { b64_json?: string; url?: string }[] };
    for (const img of payload.data) {
      if (img.url) show(img.url);
      if (img.b64_json) {
        const file = expandHomePath(await required("图片保存路径（新文件）"));
        await writeFile(file, Buffer.from(img.b64_json, "base64"), { flag: "wx", mode: 0o600 });
        show("已保存 " + file);
      }
    }
  } else show(result);
}

export async function ssh() {
  const manager = createSshTunnelManager();
  const action = await choice("SSH 隧道", [
    "查看状态",
    "配置连接",
    "生成专用密钥",
    "核对主机指纹",
    "授权公钥",
    "诊断认证",
    "启动",
    "停止",
    "重启",
    "开启自启",
    "关闭自启",
    "验证转发",
  ]);
  switch (action) {
    case "查看状态":
      return show(await manager.status());
    case "配置连接": {
      const old = await loadSshTunnel();
      const field = (label: string, value?: string) => promptText(label, { defaultValue: value });
      const config = {
        host: await field("服务器域名或 IP", old?.host),
        user: await field("SSH 用户", old?.user),
        port: Number(await field("SSH 端口", String(old?.port ?? 22))),
        identityFile: await field("私钥绝对路径", old?.identityFile),
      };
      await confirm("保存 SSH 连接配置？");
      return show(await manager.save(config));
    }
    case "生成专用密钥":
      return show(await prepareSsh({ action: "keygen" }));
    case "核对主机指纹": {
      const scan = await prepareSsh({ action: "scan" });
      show(scan.fingerprints ?? "");
      await confirm("已通过服务器控制台或管理员独立核对以上指纹，信任此主机？");
      return show(await prepareSsh({ action: "trust", scanId: scan.scanId }));
    }
    case "授权公钥":
      return show(await prepareSsh({ action: "authorize", password: await required("服务器密码", true) }));
    case "诊断认证":
      return show(await prepareSsh({ action: "diagnose" }));
    case "验证转发":
      return show(await manager.test());
    default:
      return show(
        await manager.control(
          (
            { 启动: "start", 停止: "stop", 重启: "restart", 开启自启: "enable", 关闭自启: "disable" } as const
          )[action],
        ),
      );
  }
}

export async function deploy() {
  const input = {
    email: await required("证书联系邮箱"),
    installDependencies: await promptConfirm("允许在远端安装缺少的 Nginx 和 Certbot？"),
  };
  const plan = await previewDeployment(input);
  show(plan.script);
  await confirm(`执行以上脚本，部署 ${plan.domain}？`);
  show(await executeDeployment({ ...input, planId: plan.planId }));
}

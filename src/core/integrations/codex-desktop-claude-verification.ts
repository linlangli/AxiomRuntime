import { createHash } from "node:crypto";
import path from "node:path";
import { fetch } from "undici";
import { readJsonFile, updateJsonFile } from "../config/json-store.js";
import { getConfigRoot } from "../config/paths.js";
import { readProviders } from "../config/providers-store.js";
import { readCache } from "../config/cache-store.js";
import { loadRuntimeConfig } from "../config/runtime-config.js";
import { SettingsInputError } from "../config/service-exposure.js";
import { getProxyDispatcher, resolveProviderProxy } from "../network/proxy.js";
import { buildProviderAuthHeaders, getProviderAuthScheme } from "../providers/provider-request-profile.js";
import { refreshProvider } from "../providers/provider-service.js";
import { getToolBaseUrl } from "../runner/tool-runner.js";
import type { Provider } from "../types.js";
import { isRecord } from "../utils/is-record.js";
import { buildClaudeMessages, claudeResponsesEvents } from "./codex-desktop-claude.js";

const verificationFile = () => path.join(getConfigRoot(), "codex-desktop", "claude-models.json");
const messagesUrl = (provider: Provider) => `${getToolBaseUrl("claude", provider)}/v1/messages`;
export const isDesktopClaudeModel = (model: string) => /^claude[-_.]/i.test(model);
class DesktopClaudeUncertainError extends SettingsInputError {}

export function desktopClaudeVerificationKey(provider: Provider, model: string) {
  return createHash("sha256").update(JSON.stringify([provider.name, messagesUrl(provider), getProviderAuthScheme(provider, "anthropic"), model])).digest("hex");
}

export async function readDesktopClaudeVerifications() {
  const entries = await readJsonFile<unknown>(verificationFile(), []).catch(() => []);
  return new Set(Array.isArray(entries) ? entries.filter(entry => typeof entry === "string") : []);
}

export function requestDesktopClaude(provider: Provider, body: ReturnType<typeof buildClaudeMessages>["body"], globalProxy: string | null, signal: AbortSignal, upstreamFetch = fetch) {
  const proxy = resolveProviderProxy(provider, globalProxy);
  return upstreamFetch(messagesUrl(provider), {
    method: "POST", redirect: "error", signal, dispatcher: proxy ? getProxyDispatcher(proxy) : undefined,
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...buildProviderAuthHeaders(provider.apiKey, getProviderAuthScheme(provider, "anthropic")) },
    body: JSON.stringify(body)
  });
}

async function findProvider(name: string) {
  const provider = (await readProviders()).find(candidate => candidate.name === name);
  if (!provider) throw new SettingsInputError("未找到该 Provider。");
  return provider;
}

async function readClaudeCatalog(provider: Provider) {
  const cached = (await readCache()).providers[provider.name];
  return {
    models: [...new Set([provider.model, ...(cached?.models ?? [])])].filter(isDesktopClaudeModel),
    catalogWarning: cached?.lastError ? "模型目录刷新未成功，使用本地缓存和默认模型。" : null
  };
}

export async function listDesktopClaudeModels(name: string, refresh = false) {
  const provider = await findProvider(name);
  if (refresh) await refreshProvider(provider, { preserveCatalogOnFailure: true });
  const [catalog, verifications] = await Promise.all([readClaudeCatalog(provider), readDesktopClaudeVerifications()]);
  return {
    catalogWarning: catalog.catalogWarning,
    models: catalog.models.map(model => ({ model, verified: verifications.has(desktopClaudeVerificationKey(provider, model)) }))
  };
}

export async function verifyDesktopClaudeModel(name: string, requested?: string, upstreamFetch = fetch) {
  const provider = await findProvider(name);
  const model = requested ?? provider.model;
  if (!(await readClaudeCatalog(provider)).models.includes(model)) {
    throw new SettingsInputError("请选择该 Provider 的 Claude 默认模型或已缓存的 Claude 模型。");
  }
  const proxy = (await loadRuntimeConfig()).proxyUrl ?? null;
  await verifyModel(provider, model, proxy, upstreamFetch);
  return model;
}

export async function scanDesktopClaudeModels(name: string, requested: string[], upstreamFetch = fetch) {
  const provider = await findProvider(name);
  const candidates = new Set((await readClaudeCatalog(provider)).models);
  const models = [...new Set(requested)];
  if (!models.length || models.some(model => !candidates.has(model))) {
    throw new SettingsInputError("扫描名单不在当前模型目录中，请刷新后重新确认。");
  }
  const proxy = (await loadRuntimeConfig()).proxyUrl ?? null;
  const results: Array<{ model: string; status: "verified" | "skipped" | "failed" | "unknown"; message?: string }> = [];
  for (const model of models) {
    if ((await readDesktopClaudeVerifications()).has(desktopClaudeVerificationKey(provider, model))) {
      results.push({ model, status: "skipped" });
      continue;
    }
    try {
      await verifyModel(provider, model, proxy, upstreamFetch);
      results.push({ model, status: "verified" });
    } catch (error) {
      if (!(error instanceof SettingsInputError)) throw error;
      results.push({ model, status: error instanceof DesktopClaudeUncertainError ? "unknown" : "failed", message: error.message });
    }
  }
  return results;
}

async function verifyModel(provider: Provider, model: string, proxy: string | null, upstreamFetch: typeof fetch) {
  const tool = "axiom_probe";
  const input = [{ role: "user", content: "Call axiom_probe. Then reply with its exact value." }];
  const tools = [{ type: "function", name: tool, description: "Return a static verification number.", parameters: { type: "object", properties: {}, additionalProperties: false } }];
  const probe = async (payload: Record<string, unknown>): Promise<unknown[]> => {
    const request = buildClaudeMessages({ model, tools, stream: true, max_output_tokens: 128, ...payload });
    const signal = AbortSignal.timeout(20000);
    let response: Awaited<ReturnType<typeof requestDesktopClaude>>;
    try { response = await requestDesktopClaude(provider, request.body, proxy, signal, upstreamFetch); }
    catch { throw new DesktopClaudeUncertainError("Claude Messages 探测连接失败或超时，结果待确认，未加入模型目录。"); }
    if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 429 || response.status >= 500) {
        throw new DesktopClaudeUncertainError(`Claude Messages 暂不可验证（HTTP ${response.status}），结果待确认，未加入模型目录。`);
      }
      throw new SettingsInputError(`Claude Messages 未返回流式响应（HTTP ${response.status}），未加入模型目录。`);
    }
    for await (const event of claudeResponsesEvents(response.body, model, request.names)) {
      if (event.type === "response.completed" && isRecord(event.response) && Array.isArray(event.response.output)) return event.response.output;
    }
    if (signal.aborted) throw new DesktopClaudeUncertainError("Claude Messages 读取超时，结果待确认，未加入模型目录。");
    throw new SettingsInputError("Claude 流式响应未完整结束，未加入模型目录。");
  };
  const call = (await probe({ input, tool_choice: { type: "function", name: tool } })).find(item => isRecord(item) && item.type === "function_call" && item.name === tool);
  if (!isRecord(call) || !call.call_id) throw new SettingsInputError("Claude 未返回工具调用，未加入模型目录。");
  const output = await probe({ input: [...input, call, { type: "function_call_output", call_id: call.call_id, output: "42" }], tool_choice: "none" });
  if (!output.some(item => isRecord(item) && item.type === "message" && Array.isArray(item.content) && item.content.some(part => isRecord(part) && typeof part.text === "string" && /\b42\b/.test(part.text)))) {
    throw new SettingsInputError("Claude 未正确回传工具结果，未加入模型目录。");
  }
  const key = desktopClaudeVerificationKey(provider, model);
  await updateJsonFile<string[]>(verificationFile(), [], entries => [...new Set([...(Array.isArray(entries) ? entries : []), key])]);
}

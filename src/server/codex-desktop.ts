import { accountAuthorization, accountModelAlias, listChatAccounts, parseAccountAlias, primaryAccount } from "../core/integrations/codex-accounts.js";
import fs from "node:fs/promises";
import https from "node:https";
import type http from "node:http";
import path from "node:path";
import { fetch } from "undici";
import { createSecureContext } from "node:tls";
import { X509Certificate, createPrivateKey } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { parse } from "smol-toml";
import { codexHome, desktopDir, desktopOrigin, desktopRoutes, desktopSecret } from "../core/integrations/codex-desktop.js";
import { desktopResponseOutcome, normalizeDesktopRelayInput } from "../core/integrations/codex-desktop-responses.js";
import { buildClaudeMessages, claudeResponsesStream, DesktopClaudeInputError } from "../core/integrations/codex-desktop-claude.js";
import { requestDesktopClaude } from "../core/integrations/codex-desktop-claude-verification.js";
import { loadRuntimeConfig } from "../core/config/runtime-config.js";
import { SettingsInputError } from "../core/config/service-exposure.js";
import { getProxyDispatcher, normalizeProxyUrl, resolveProviderProxy } from "../core/network/proxy.js";
import { buildProviderAuthHeaders, getProviderAuthScheme } from "../core/providers/provider-request-profile.js";
import { getToolBaseUrl } from "../core/runner/tool-runner.js";
import { streamResponse } from "../core/runner/openai-usage-http.js";
import { recordUsageFromResponse } from "../core/runner/openai-usage-recording.js";
import { newTraceId, withLogContext, writeLog } from "../core/logs/log-service.js";
import { isRecord } from "../core/utils/is-record.js";
import { readBoundedRequestBody, RequestBodyTooLargeError } from "./runtime-server.js";

const official = "https://chatgpt.com/backend-api/codex";
const maxBytes = 32 * 1024 * 1024;

async function officialProxyUrl() {
  try {
    const config = parse(await fs.readFile(path.join(codexHome(), "config.toml"), "utf8"));
    return isRecord(config.proxy) && typeof config.proxy.url === "string" ? normalizeProxyUrl(config.proxy.url) : null;
  } catch {
    return null;
  }
}
const json = (res: http.ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
};

export function desktopHandler(secret: string, upstreamFetch = fetch) {
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    let dispatched: { provider: string; model: string } | undefined;
    try {
      if (req.headers.host !== new URL(desktopOrigin).host || req.headers.origin || req.headers["x-axiom-desktop"] !== secret) {
        return json(res, 403, { error: "Desktop credentials required." });
      }
      const url = new URL(req.url ?? "/", desktopOrigin);
      if (req.method === "GET" && url.pathname === "/health") { res.writeHead(204, { "x-axiom-desktop-pid": String(process.pid) }).end(); return; }
      const authorization = req.headers.authorization;
      const officialToken = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
      const catalog = req.method === "GET" && url.pathname === "/v1/models";
      const compact = url.pathname === "/v1/responses/compact";
      if (!catalog && !(req.method === "POST" && (url.pathname === "/v1/responses" || compact))) return json(res, 404, {});
      const routes = await desktopRoutes();
      const globalProxy = (await loadRuntimeConfig()).proxyUrl ?? null;
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (officialToken && authorization) headers.authorization = authorization;
      for (const key of ["chatgpt-account-id", "originator", "version", "user-agent", "openai-beta"]) {
        if (typeof req.headers[key] === "string") headers[key] = req.headers[key];
      }
      const abort = new AbortController();
      res.once("close", () => abort.abort());
      if (catalog) {
        const proxy = globalProxy ?? await officialProxyUrl();
        const endpoint = new URL(official + "/models");
        if (url.searchParams.has("client_version")) endpoint.searchParams.set("client_version", url.searchParams.get("client_version")!);
        const readModels = async (auth: typeof headers) => {
          const response = await upstreamFetch(endpoint, { headers: auth, redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]),
            dispatcher: proxy ? getProxyDispatcher(proxy) : undefined });
          if (!response.ok) { await response.body?.cancel(); return { status: response.status, models: [] }; }
          const data = await response.json();
          if (!isRecord(data) || !Array.isArray(data.models)) throw new Error("Bad catalog.");
          return { status: 200, models: data.models.filter(isRecord) };
        };
        const primary = officialToken ? await primaryAccount(officialToken, headers["chatgpt-account-id"]) : null;
        const accounts = officialToken ? (await listChatAccounts()).filter(account => account.available && account.id !== primary?.id) : [];
        const [native, ...extra] = await Promise.all([
          officialToken ? readModels(headers).catch(() => ({ status: 502, models: [] })) : { status: 403, models: [] },
          ...accounts.map(async account => {
            try {
              const auth = await accountAuthorization(account.id, proxy, abort.signal);
              const { models } = await readModels({ ...headers, ...auth.headers });
              return { models: models.flatMap(entry => {
                if (typeof entry.slug !== "string" || entry.visibility === "hide") return [];
                const slug = accountModelAlias(account.id, entry.slug);
                return slug ? [{ ...entry, slug, display_name: account.label + " · " + entry.slug, upgrade: null, use_responses_lite: false }] : [];
              }) };
            } catch { return { models: [] }; }
          })
        ] as const);
        const models = native.models;
        const accountModels = extra.flatMap(item => item.models);
        if (abort.signal.aborted) return;
        if (native.status !== 200 && !accountModels.length && !routes.length) return json(res, native.status, { error: "Official catalog unavailable." });
        const aliases = routes.map(({ provider, model, alias, claude }) => {
          const entry = models.find(item => item.slug === model);
          return { ...(entry ?? { description: model, shell_type: "shell_command", base_instructions: "Help the user with coding tasks.",
            supported_reasoning_levels: [], support_verbosity: false, truncation_policy: { mode: "tokens", limit: 10000 },
            experimental_supported_tools: [], input_modalities: ["text"] }), ...(claude ? { input_modalities: ["text", "image"] } : {}), priority: 1000, supported_in_api: true,
            slug: alias, display_name: provider.name + " · " + model, visibility: "list", upgrade: null, use_responses_lite: false };
        });
        return json(res, 200, { models: [...models.map(model => ({ ...model, ...(primary ? { display_name: primary.label + " · " + model.slug } : {}), use_responses_lite: false })), ...accountModels, ...aliases] });
      }
      let body: Record<string, unknown>;
      try {
        let raw = await readBoundedRequestBody(req, maxBytes);
        if (req.headers["content-encoding"] === "zstd") raw = zstdDecompressSync(raw, { maxOutputLength: maxBytes });
        else if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") return json(res, 415, {});
        const value: unknown = JSON.parse(raw.toString("utf8"));
        if (!isRecord(value) || typeof value.model !== "string") return json(res, 400, {});
        body = value;
      } catch (error) { return json(res, error instanceof RequestBodyTooLargeError ? 413 : 400, {}); }
      const selected = String(body.model);
      const route = routes.find(item => item.alias === selected);
      const accountRoute = parseAccountAlias(selected);
      if (!route && !accountRoute && selected.startsWith("axiom-")) return json(res, 404, { error: "Model disabled or unavailable." });
      if (!route && !officialToken) return json(res, 403, { error: "ChatGPT credentials required for official models." });
      const base = route ? getToolBaseUrl("codex", route.provider) : official;
      const proxy = route ? resolveProviderProxy(route.provider, globalProxy) : globalProxy ?? await officialProxyUrl();
      const model = accountRoute?.model ?? route?.model ?? selected;
      let provider = route?.provider.name ?? "";
      if (accountRoute) {
        const auth = await accountAuthorization(accountRoute.id, proxy, abort.signal).catch(() => null);
        if (!auth) return json(res, 403, { error: "ChatGPT 账号已移除或登录失效，请在本地配置中检查该账号。" });
        Object.assign(headers, auth.headers);
        provider = "ChatGPT（" + auth.label + "）";
      } else if (!provider) {
        const primary = await primaryAccount(officialToken, headers["chatgpt-account-id"]);
        provider = "ChatGPT（" + (primary?.label ?? "账户未知") + "）";
      }
      dispatched = { provider, model };
      const request = { ...body, ...(route ? { input: normalizeDesktopRelayInput(body.input) } : {}), model };
      let response: Response;
      if (route?.claude) {
        if (compact) return json(res, 400, { error: { message: "Claude does not support Codex remote compaction. Start a new chat or switch models.", type: "invalid_request_error" } });
        const messages = buildClaudeMessages(request);
        const upstream = await requestDesktopClaude(route.provider, messages.body, globalProxy, abort.signal, upstreamFetch);
        if (!upstream.ok || !upstream.body || !upstream.headers.get("content-type")?.includes("text/event-stream")) {
          await upstream.body?.cancel();
          const status = upstream.ok ? 502 : upstream.status;
          await writeLog({ category: "provider", action: "codex_desktop_request_settled", message: "Claude Messages request failed.", metadata: { provider, model, status } });
          return json(res, status, { error: { message: `Claude Messages did not return a stream (HTTP ${upstream.status}).`, type: "upstream_error" } });
        }
        response = new Response(claudeResponsesStream(upstream.body, model, messages.names), { headers: { "content-type": "text/event-stream" } });
      } else {
        response = await upstreamFetch(base + (compact ? "/responses/compact" : "/responses"), {
          method: "POST", redirect: "error", signal: abort.signal, dispatcher: proxy ? getProxyDispatcher(proxy) : undefined,
          headers: route ? { "content-type": "application/json", ...buildProviderAuthHeaders(route.provider.apiKey, getProviderAuthScheme(route.provider, "openai")) } : headers,
          body: JSON.stringify(request)
        });
      }
      if (accountRoute && response.status === 401) {
        await response.body?.cancel();
        await writeLog({ category: "provider", action: "codex_desktop_request_settled", message: "ChatGPT authorization rejected.", metadata: { provider, model, tool: "codex", status: 401 } });
        // A managed login rejection must not trigger the desktop client's primary OAuth recovery.
        return json(res, 403, { error: { message: "所选 ChatGPT 账号的授权已失效，请在工具配置中重新添加该账号。", type: "authentication_error" } });
      }
      res.statusCode = response.status;
      const contentType = response.headers.get("content-type") ?? "application/octet-stream";
      res.setHeader("content-type", contentType);
      const captured = await streamResponse(response, res);
      res.end();
      dispatched = undefined;
      const text = captured.toString("utf8");
      const outcome = desktopResponseOutcome(response.status, contentType, text);
      await recordUsageFromResponse({ provider, tool: "codex", fallbackModel: model, records: [], text, contentType });
      await writeLog({ category: "provider", action: "codex_desktop_request_settled", message: "Desktop request settled.", metadata: { provider, model, tool: "codex", status: response.status, outcome } });
    } catch (error) {
      if (dispatched && !(error instanceof DesktopClaudeInputError)) await writeLog({ category: "provider", action: "codex_desktop_request_settled", message: "Desktop request interrupted.", metadata: { ...dispatched, status: 502, tool: "codex" } });
      if (error instanceof DesktopClaudeInputError && !res.headersSent) return json(res, 400, { error: { message: error.message, type: "invalid_request_error" } });
      if (!res.headersSent) json(res, 502, { error: "Desktop gateway unavailable." });
      else res.destroy();
    }
  };
}

export async function readDesktopTransportTls() {
  const dir = desktopDir();
  const [cert, key] = await Promise.all(["localhost.pem", "localhost-key.pem"].map(name => fs.readFile(path.join(dir, name)))).catch(() => {
    throw new SettingsInputError("请先配置本机受信任 HTTPS 证书（见使用手册 Codex 桌面端）；未修改 Codex。");
  });
  try {
    createSecureContext({ cert, key });
    const identity = new X509Certificate(cert);
    if (!identity.checkIP("127.0.0.1") || Date.parse(identity.validFrom) > Date.now() || Date.parse(identity.validTo) <= Date.now() || !identity.checkPrivateKey(createPrivateKey(key))) throw new Error();
  } catch {
    throw new SettingsInputError("本机证书无效、已过期或不匹配。未修改 Codex。");
  }
  return { cert, key };
}

export async function startDesktopTransport() {
  const { cert, key } = await readDesktopTransportTls();
  const secret = await desktopSecret();
  const handler = desktopHandler(secret);
  const server = https.createServer({ cert, key }, (req, res) => void withLogContext({ traceId: newTraceId() }, () => handler(req, res)));
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(Number(new URL(desktopOrigin).port), "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
  } catch {
    throw new SettingsInputError("本机 HTTPS 网关无法监听 127.0.0.1:48567；端口可能被其他进程或旧版 AxiomRuntime 占用。未修改 Codex。");
  }
  return { close: () => { server.close(); server.closeAllConnections(); } };
}

export function verifyDesktopTransport(cert: Buffer, secret: string, pid: string): Promise<boolean> {
  return new Promise(resolve => {
    const request = https.get(`${desktopOrigin}/health`, { ca: cert, headers: { "x-axiom-desktop": secret }, signal: AbortSignal.timeout(1500) }, response => {
      response.resume();
      resolve(response.statusCode === 204 && response.headers["x-axiom-desktop-pid"] === pid);
    });
    request.on("error", () => resolve(false));
  });
}

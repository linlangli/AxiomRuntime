import { randomUUID } from "node:crypto";
import type { CliToolType, Provider } from "../../core/types.js";
import { loadRuntimeConfig } from "../../core/config/runtime-config.js";
import { applyProxyToEnv, resolveProviderProxy } from "../../core/network/proxy.js";
import { resolveExactProviderForTool, resolveProviderForTool } from "../../core/runner/fallback.js";
import { buildRunnerEnv, cleanupTemporaryFiles, getToolBaseUrl, writeTemporaryClaudeSettings } from "../../core/runner/tool-runner.js";
import { resolveClaudePermissionMode, type ClaudePermissionResolution } from "../../core/runner/claude-permission-policy.js";
import { resolveToolCommand } from "../../core/runner/command-resolver.js";
import { startOpenAiUsageProxy, type OpenAiUsageProxy } from "../../core/runner/openai-usage-proxy.js";
import type { TelegramPermissionMode } from "../config.js";
import type { PermissionRequest } from "./types.js";

export type RuntimeSelection = {
  provider: Provider;
  model: string;
  env: NodeJS.ProcessEnv;
  command: string;
  temporaryFiles: string[];
  claudeSettingsPath: string | null;
  claudePermission: ClaudePermissionResolution | null;
  usageProxy: OpenAiUsageProxy;
};

export async function prepareEngineRuntime(
  tool: CliToolType,
  providerName?: string,
  modelName?: string,
  permissionMode?: TelegramPermissionMode
): Promise<RuntimeSelection> {
  // Telegram resolves and orders fallback candidates before invoking an
  // engine. Once a candidate is selected, execute it exactly so the engine
  // cannot perform a second, conflicting provider fallback.
  const { provider, model } = providerName
    ? await resolveExactProviderForTool(tool, providerName, modelName)
    : await resolveProviderForTool(tool, providerName, modelName);
  const command = resolveWorkingCommand(tool);
  if (!command) {
    throw new Error(`Failed to find ${tool} CLI. Run \`ai doctor\` to check local CLI installation.`);
  }

  const claudePermission = tool === "claude"
    ? resolveClaudePermissionMode(permissionMode ?? "default")
    : null;
  const effectiveProvider = claudePermission?.constrained ? { ...provider, mode: "ask" as const } : provider;
  const temporaryFiles: string[] = [];
  const usageProxy = await startOpenAiUsageProxy({
    provider: effectiveProvider,
    model,
    tool: "telegram",
    engine: tool
  });

  try {
    const routedProvider = { ...effectiveProvider, baseUrl: usageProxy.baseUrl };
    const runtimeConfig = await loadRuntimeConfig();
    // Telegram 子进程此前从不继承代理 env；现在与 CLI 路径对齐（Provider 级优先、全局默认兜底）。
    const env = applyProxyToEnv(
      {
        ...buildRunnerEnv(tool, routedProvider, model),
        AI_GATEWAY_SOURCE: "telegram"
      },
      resolveProviderProxy(effectiveProvider, runtimeConfig.proxyUrl)
    );
    const claudeSettingsPath = tool === "claude"
      ? writeTemporaryClaudeSettings(routedProvider, {
          permissionMode: permissionMode === "readOnly"
            ? "readOnly"
            : claudePermission?.privileged
              ? "safeDefault"
              : "provider"
        })
      : null;
    if (claudeSettingsPath) temporaryFiles.push(claudeSettingsPath);
    return { provider, model, env, command, temporaryFiles, claudeSettingsPath, claudePermission, usageProxy };
  } catch (error) {
    cleanupTemporaryFiles(temporaryFiles);
    await usageProxy.close().catch(() => undefined);
    throw error;
  }
}

export async function cleanupRuntime(runtime: RuntimeSelection): Promise<void> {
  cleanupTemporaryFiles(runtime.temporaryFiles);
  await runtime.usageProxy.close().catch(() => undefined);
}

export function resolveWorkingCommand(tool: CliToolType): string | null {
  return resolveToolCommand(tool);
}

export function createCommandPermissionRequest(tool: string, command: string): PermissionRequest {
  return {
    id: randomUUID(),
    tool,
    description: `Confirm command before running in Telegram ${tool}.`,
    command,
    params: { command }
  };
}

export function summarizeRuntime(provider: Provider, model: string, tool: CliToolType): Record<string, unknown> {
  return {
    provider: provider.name,
    model,
    baseUrl: getToolBaseUrl(tool, provider)
  };
}

export function formatEngineTimeout(engineLabel: string, timeoutMs: number | undefined, providerName?: string, model?: string, idleTimeout = false): string {
  if (idleTimeout && timeoutMs) {
    return [
      `${engineLabel} 连续 ${formatDuration(timeoutMs)} 没有输出或工具进度，任务已停止。`,
      [providerName, model].filter(Boolean).join(" / ")
    ].filter(Boolean).join("\n");
  }
  return [
    `${engineLabel} 请求超时，已自动停止。`,
    timeoutMs ? `超时时间：${formatDuration(timeoutMs)}` : "",
    providerName && model ? `Provider：${providerName} / ${model}` : "",
    "这通常是 CLI 子进程、provider 上游或网络连接卡住导致的。"
  ].filter(Boolean).join("\n");
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return remaining ? `${minutes}m ${remaining}s` : `${minutes}m`;
}

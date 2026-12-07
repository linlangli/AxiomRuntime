// The native Codex app-server owns OAuth, token rotation and the browser callback.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { SettingsInputError } from "../config/service-exposure.js";
import { applyProxyToEnv } from "../network/proxy.js";
import { isRecord } from "../utils/is-record.js";
import { CHATGPT_CLI_ARGS, buildCodexChatGptEnv, requireCodexCommand } from "./codex-provider-config.js";

export async function nativeAccountAuth(home: string, proxy: string | null, signal: AbortSignal, onLoginUrl?: (url: string) => void) {
  const child = spawn(requireCodexCommand(), [...CHATGPT_CLI_ARGS, "app-server", "--listen", "stdio://"], {
    cwd: home, env: applyProxyToEnv(buildCodexChatGptEnv(home), proxy), stdio: ["pipe", "pipe", "ignore"]
  });
  const lines = createInterface({ input: child.stdout });
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(onLoginUrl ? 5 * 60_000 : 20_000)]);
  const failed = () => new SettingsInputError("Codex 账号授权失败或已过期，请重新登录该账号。");
  let loginId: string | undefined;
  await new Promise<void>((resolve, reject) => {
    const stop = () => reject(failed());
    const send = (data: object) => child.stdin.write(JSON.stringify(data) + "\n");
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.once("close", stop);
    timeout.addEventListener("abort", stop, { once: true });
    if (timeout.aborted) return stop();
    lines.on("line", line => {
      try {
        const msg = JSON.parse(line);
        if (msg.error) return stop();
        if (msg.id === 1) {
          send({ method: "initialized" });
          send(onLoginUrl ? { id: 2, method: "account/login/start", params: { type: "chatgpt" } }
            : { id: 2, method: "getAuthStatus", params: { includeToken: false, refreshToken: true } });
        } else if (msg.id === 2) {
          if (!onLoginUrl) return msg.result?.authMethod === "chatgpt" ? resolve() : stop();
          const result = msg.result;
          if (!isRecord(result) || typeof result.authUrl !== "string" || typeof result.loginId !== "string") return stop();
          if (new URL(result.authUrl).origin !== "https://auth.openai.com") return stop();
          loginId = result.loginId;
          onLoginUrl(result.authUrl);
        } else if (loginId && msg.method === "account/login/completed" && msg.params?.loginId === loginId) {
          if (msg.params.success === true) resolve(); else stop();
        }
      } catch { stop(); }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "axiomruntime", version: "1" } } });
  }).finally(() => { lines.close(); child.stdin.end(); child.kill(); });
}

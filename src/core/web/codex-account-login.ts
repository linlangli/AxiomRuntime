import { loadRuntimeConfig } from "../config/runtime-config.js";
import { SettingsInputError } from "../config/service-exposure.js";
import { loginChatAccount } from "../integrations/codex-accounts.js";

export function createAccountLogin() {
  let current: AbortController | undefined;
  let state: { status: "idle" | "pending" | "done" | "error"; url?: string; message?: string } = { status: "idle" };
  return {
    status: () => state,
    start() {
      if (current) throw new SettingsInputError("已有登录正在进行。");
      const controller = new AbortController();
      current = controller;
      state = { status: "pending" };
      void (async () => {
        try {
          const { proxyUrl } = await loadRuntimeConfig();
          await loginChatAccount(proxyUrl ?? null, controller.signal, url => {
            if (!controller.signal.aborted) state = { status: "pending", url };
          });
          state = { status: "done" };
        } catch {
          state = controller.signal.aborted ? { status: "idle" } : { status: "error", message: "登录未完成。请确认已安装 Codex CLI，并重新授权。" };
        } finally { current = undefined; }
      })();
      return state;
    },
    cancel() { current?.abort(); }
  };
}

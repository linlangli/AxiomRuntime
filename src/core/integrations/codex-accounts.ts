import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { withJsonFileLock } from "../config/json-store.js";
import { SettingsInputError } from "../config/service-exposure.js";
import { isRecord } from "../utils/is-record.js";
import { codexHome, desktopDir } from "./codex-desktop.js";
import { atomicWriteFile } from "./codex-provider-config.js";
import { nativeAccountAuth } from "./codex-account-auth.js";

const root = () => path.join(desktopDir(), "accounts");
const validId = /^[a-f0-9]{32}$/;
const validModel = /^[\w][\w.-]{0,149}$/;
const unavailable = () => new SettingsInputError("该 ChatGPT 账号不可用，请在工具配置中重新登录。");
function home(id: string) {
  if (!validId.test(id)) throw unavailable();
  return path.join(root(), id);
}
function claims(token: unknown): Record<string, unknown> {
  try {
    if (typeof token === "string") {
      const parsed = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
      if (isRecord(parsed)) return parsed;
    }
  } catch { /* Opaque tokens cannot supply an account label. */ }
  return {};
}
function identity(accountId: unknown, email: unknown) {
  if (typeof accountId !== "string" || !accountId || /[\s\x00-\x1f]/.test(accountId) ||
    typeof email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 200) return null;
  const id = createHash("sha256").update(JSON.stringify([accountId, email.toLowerCase()])).digest("hex").slice(0,32);
  return { id, label: email.toLowerCase() + " · " + id.slice(0,8) };
}
async function credentials(dir: string) {
  const file = path.join(dir, "auth.json");
  const raw = await fs.readFile(file, "utf8");
  const auth = JSON.parse(raw);
  const tokens = auth?.tokens;
  const info = identity(tokens?.account_id, claims(tokens?.id_token).email);
  if (auth?.auth_mode !== "chatgpt" || !info || typeof tokens.access_token !== "string" || !tokens.access_token ||
    typeof tokens.refresh_token !== "string" || !tokens.refresh_token) throw unavailable();
  return { ...info, raw, token: tokens.access_token as string, accountId: tokens.account_id as string };
}
export async function primaryAccount(token: string, header?: string) {
  const access = claims(token);
  const auth = access["https://api.openai.com/auth"];
  const profile = access["https://api.openai.com/profile"];
  if (isRecord(auth) && isRecord(profile) && (!header || auth.chatgpt_account_id === header)) {
    const info = identity(auth.chatgpt_account_id, profile.email);
    if (info) return info;
  }
  const file = await credentials(codexHome()).catch(() => null);
  return file && file.token === token && (!header || file.accountId === header) ? { id: file.id, label: file.label } : null;
}
export async function listChatAccounts() {
  const dirs = await fs.readdir(root(), { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Promise.all(dirs.filter(dir => dir.isDirectory() && validId.test(dir.name)).map(async dir => {
    const account = await credentials(home(dir.name)).catch(() => null);
    return { id: dir.name, label: account?.label ?? dir.name.slice(0,8), available: account?.id === dir.name };
  }));
}
function accountLock<T>(id: string, fn: () => Promise<T>) {
  home(id);
  return withJsonFileLock(path.join(root(), ".lock-" + id), fn);
}
export async function removeChatAccount(id: string) {
  return accountLock(id, () => fs.rm(home(id), { recursive: true, force: true }));
}
export async function loginChatAccount(proxy: string | null, signal: AbortSignal, onUrl: (url: string) => void) {
  await fs.mkdir(root(), { recursive: true, mode: 0o700 });
  const staging = await fs.mkdtemp(path.join(root(), ".login-"));
  try {
    await nativeAccountAuth(staging, proxy, signal, onUrl);
    const account = await credentials(staging);
    await accountLock(account.id, async () => {
      signal.throwIfAborted();
      await fs.mkdir(home(account.id), { recursive: true, mode: 0o700 });
      await atomicWriteFile(path.join(home(account.id), "auth.json"), account.raw, 0o600);
    });
  } finally { await fs.rm(staging, { recursive: true, force: true }); }
}
export function accountModelAlias(id: string, model: string) {
  return validId.test(id) && validModel.test(model) ? 'axiom-account-' + id + '-' + model : null;
}
export function parseAccountAlias(alias: string) {
  const match = /^axiom-account-([a-f0-9]{32})-(.+)$/.exec(alias);
  return match && validModel.test(match[2]) ? { id: match[1], model: match[2] } : null;
}
export async function accountAuthorization(id: string, proxy: string | null, signal: AbortSignal) {
  return accountLock(id, async () => {
    const dir = home(id);
    let account = await credentials(dir);
    if (account.id !== id) throw unavailable();
    const exp = claims(account.token).exp;
    if (typeof exp !== "number" || exp * 1000 < Date.now() + 60_000) {
      await nativeAccountAuth(dir, proxy, signal);
      account = await credentials(dir);
      if (account.id !== id) throw unavailable();
    }
    return { label: account.label, headers: { authorization: "Bearer " + account.token, "chatgpt-account-id": account.accountId } };
  });
}

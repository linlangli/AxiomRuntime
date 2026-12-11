import { execFile } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSecureContext } from "node:tls";
import { promisify } from "node:util";
import { withJsonFileLock } from "../config/json-store.js";
import { SettingsInputError } from "../config/service-exposure.js";
import { desktopDir } from "./codex-desktop.js";

const execute = promisify(execFile);
const setupScript = fileURLToPath(new URL("../../../scripts/setup-codex-desktop-tls.command", import.meta.url));
const host = "127.0.0.1";

export async function ensureDesktopCertificateTrust(confirm: (fingerprint: string) => Promise<boolean>) {
  if (process.platform !== "darwin") throw new SettingsInputError("证书自动配置仅支持 macOS。");
  const directory = desktopDir();
  return withJsonFileLock(path.join(directory, "tls-setup"), async () => {
    try {
      await execute("/bin/bash", [setupScript, "--generate-only"], { timeout: 15_000 });
    } catch {
      throw new SettingsInputError("无法准备本机 HTTPS 证书。请检查证书与私钥是否成对存在，以及 Runtime 配置目录权限。");
    }
    const { cert: certPem, identity: cert } = await readDesktopTransportTls();
    const file = path.join(directory, "localhost.pem");
    const verify = (certificate: string) => execute("/usr/bin/security",
      ["verify-cert", "-c", certificate, "-p", "ssl", "-n", host, "-L", "-q"], { timeout: 15_000 })
      .then(() => true, () => false);
    if (await verify(file)) return true;
    if (cert.ca || cert.subjectAltName !== "IP Address:" + host ||
        cert.subject !== cert.issuer || !cert.verify(cert.publicKey)) {
      throw new SettingsInputError("请通过 macOS 钥匙串信任自备证书的签发链。自动信任仅支持专用于 127.0.0.1 的自签名叶证书。");
    }
    if (!await confirm(cert.fingerprint256)) return false;

    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-cert-"));
    const approved = path.join(temporary, "localhost.pem");
    try {
      await fs.writeFile(approved, cert.toString(), { mode: 0o600, flag: "wx" });
      await execute("/usr/bin/security", ["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-s", host,
        "-k", path.join(os.homedir(), "Library/Keychains/login.keychain-db"), approved], { timeout: 120_000 });
    } catch {
      throw new SettingsInputError("macOS 未完成证书信任授权。请解锁登录钥匙串并重试。");
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
    if (!(await fs.readFile(file)).equals(certPem) || !await verify(file)) {
      throw new SettingsInputError("本机 HTTPS 证书未通过 macOS 信任验证，网关未启用。");
    }
    return true;
  });
}


export async function readDesktopTransportTls() {
  const dir = desktopDir();
  const [cert, key] = await Promise.all(["localhost.pem", "localhost-key.pem"].map(name => fs.readFile(path.join(dir, name)))).catch(() => {
    throw new SettingsInputError("请在 macOS 终端运行 ai codex-gateway setup-tls 配置本机 HTTPS 证书，然后重试；未修改 Codex。");
  });
  try {
    createSecureContext({ cert, key });
    const identity = new X509Certificate(cert);
    const now = Date.now();
    if (!identity.checkIP(host) || !identity.checkPrivateKey(createPrivateKey(key)) ||
        now < Date.parse(identity.validFrom) || now >= Date.parse(identity.validTo)) throw new Error();
    return { cert, key, identity };
  } catch {
    throw new SettingsInputError("本机证书无效、已过期或不匹配。请更换成对文件；未修改 Codex。");
  }
}

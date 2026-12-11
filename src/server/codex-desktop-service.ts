import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { withJsonFileLock } from "../core/config/json-store.js";
import { SettingsInputError } from "../core/config/service-exposure.js";
import { getConfigRoot } from "../core/config/paths.js";
import { codexHome, desktopDir, desktopOrigin, desktopSecret, disableDesktopGateway, getDesktopGatewayStatus, registerDesktopGateway } from "../core/integrations/codex-desktop.js";
import { atomicWriteFile } from "../core/integrations/codex-provider-config.js";
import { verifyDesktopTransport } from "./codex-desktop.js";
import { readDesktopTransportTls } from "../core/integrations/codex-desktop-tls.js";

const execute = promisify(execFile);
const runLaunchctl = async (args: string[]) => (await execute("/bin/launchctl", args, { timeout: 15_000, maxBuffer: 256 * 1024 })).stdout;
const workerEntry = fileURLToPath(new URL("./codex-desktop-worker.js", import.meta.url));
const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

function desktopPortOccupied() {
  return new Promise<boolean>((resolve, reject) => {
    const socket = net.connect(Number(new URL(desktopOrigin).port), "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", (error: NodeJS.ErrnoException) => error.code === "ECONNREFUSED" ? resolve(false) : reject(error));
    socket.setTimeout(1500, () => { socket.destroy(); reject(new SettingsInputError("无法检查本机端口 48567。")); });
  });
}

type DesktopServiceDependencies = {
  platform?: string;
  home?: string;
  run?: typeof runLaunchctl;
  readTls?: typeof readDesktopTransportTls;
  probe?: typeof verifyDesktopTransport;
  portOccupied?: typeof desktopPortOccupied;
  startupTimeout?: number;
};

export function createDesktopGatewayService(dependencies: DesktopServiceDependencies = {}) {
  const supported = (dependencies.platform ?? process.platform) === "darwin";
  const root = getConfigRoot();
  const codex = path.resolve(codexHome());
  const directory = desktopDir();
  const label = `life.offerpilot.axiom-desktop-${createHash("sha256").update(JSON.stringify([root, codex])).digest("hex").slice(0, 16)}`;
  const domain = `gui/${process.getuid?.() ?? 0}`;
  const target = `${domain}/${label}`;
  const manifest = path.join(dependencies.home ?? os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const logPath = path.join(directory, "service.log");
  const run = dependencies.run ?? runLaunchctl;
  const readTls = dependencies.readTls ?? readDesktopTransportTls;
  const probe = dependencies.probe ?? verifyDesktopTransport;
  const lock = path.join(directory, "gateway-service");

  async function inspect() {
    try {
      const output = await run(["print", target]);
      return { pid: output.match(/^\s*pid = (\d+)\s*$/m)?.[1] };
    } catch (error) {
      if ((error as { code?: unknown }).code === 113) return null;
      throw new SettingsInputError("无法访问 macOS 登录用户的 launchd 服务。请在已登录的桌面会话中操作。");
    }
  }

  async function stopJob() {
    await fs.unlink(manifest).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (await inspect()) {
      try { await run(["bootout", target]); }
      catch (error) { if (await inspect()) throw error; }
      if (await inspect()) throw new Error("Desktop LaunchAgent remains loaded.");
    }
  }

  async function start() {
    if (!supported) throw new SettingsInputError("Codex 网关后台托管当前仅支持 macOS。未修改 Codex。");
    await withJsonFileLock(lock, async () => {
      const { cert } = await readTls();
      const loaded = await inspect();
      if (!loaded && await (dependencies.portOccupied ?? desktopPortOccupied)()) {
        throw new SettingsInputError("端口 48567 已被占用。如果是旧版网关，请先关闭原来的启动终端，再重新启动网关。未修改 Codex。");
      }
      const secret = await desktopSecret();
      let installed = false;
      try {
        if (!loaded) {
          if ([root, codex, process.execPath, workerEntry, logPath].some(value => /[\x00-\x1f]/.test(value))) throw new SettingsInputError("后台服务路径无效。未修改 Codex。");
          await fs.mkdir(path.dirname(manifest), { recursive: true, mode: 0o700 });
          await (await fs.open(logPath, "a", 0o600)).close();
          await atomicWriteFile(manifest, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(workerEntry)}</string></array>
<key>WorkingDirectory</key><string>${xml(root)}</string>
<key>EnvironmentVariables</key><dict><key>AI_GATEWAY_HOME</key><string>${xml(root)}</string><key>CODEX_HOME</key><string>${xml(codex)}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>5</integer>
<key>StandardOutPath</key><string>${xml(logPath)}</string><key>StandardErrorPath</key><string>${xml(logPath)}</string>
</dict></plist>
`, 0o600);
          installed = true;
          await run(["bootstrap", domain, manifest]).catch(() => { throw new SettingsInputError(`无法安装网关后台服务。请检查 ${logPath}。未修改 Codex。`); });
        }
        const deadline = Date.now() + (dependencies.startupTimeout ?? 8_000);
        do {
          const job = await inspect();
          if (job?.pid && await probe(cert, secret, job.pid)) {
            await registerDesktopGateway(secret);
            return;
          }
          await delay(150);
        } while (Date.now() < deadline);
        throw new SettingsInputError(`后台网关未通过本机 HTTPS 健康检查。请检查 ${logPath}。未修改 Codex。`);
      } catch (error) {
        if (installed) try { await stopJob(); } catch {
          throw new SettingsInputError(`网关未启用，且后台服务清理失败。请运行 ai codex-gateway off，并检查 ${logPath}。`);
        }
        throw error;
      }
    });
  }

  async function off() {
    await withJsonFileLock(lock, async () => {
      await disableDesktopGateway();
      if (!supported) return;
      try { await stopJob(); }
      catch { throw new SettingsInputError(`已退出网关路由，但后台服务未能停止。请重新运行 ai codex-gateway off，并检查 ${logPath}。`); }
    });
  }

  async function status() {
    const route = await getDesktopGatewayStatus();
    let running: boolean | null = false;
    if (supported) {
      try {
        const job = await inspect();
        if (job?.pid) {
          const [{ cert }, secret] = await Promise.all([readTls(), fs.readFile(path.join(directory, "access-key"), "utf8")]);
          running = await probe(cert, secret, job.pid);
        }
      } catch { running = null; }
    }
    return { ...route, running, logPath };
  }

  return { start, off, status };
}

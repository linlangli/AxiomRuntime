import { startDesktopTransport } from "./codex-desktop.js";

try {
  const transport = await startDesktopTransport();
  const stop = () => transport.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Codex 桌面网关启动失败。");
  process.exitCode = 1;
}

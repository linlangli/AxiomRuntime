import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { StringDecoder } from "node:string_decoder";

export type SpawnCaptureOptions = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  idleTimeout?: boolean;
  killGraceMs?: number;
  onStdout?: (chunk: string) => void | Promise<void>;
  onStderr?: (chunk: string) => void | Promise<void>;
};

export type SpawnCaptureResult = {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
};

export async function spawnCapture(options: SpawnCaptureOptions, onProcess?: (child: ChildProcess) => void): Promise<SpawnCaptureResult> {
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32"
  });
  onProcess?.(child);

  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let aborted = false;
  let killTimer: NodeJS.Timeout | undefined;
  let timeout: NodeJS.Timeout | undefined;
  function recordOutput(): void {
    if (options.idleTimeout && !timedOut && !aborted) timeout?.refresh();
  }
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");

  child.stdout?.on("data", (chunk: Buffer) => {
    recordOutput();
    const text = stdoutDecoder.write(chunk);
    stdout += text;
    void options.onStdout?.(text);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    recordOutput();
    const text = stderrDecoder.write(chunk);
    stderr += text;
    void options.onStderr?.(text);
  });

  const requestTermination = (reason: "timeout" | "abort"): void => {
    if (timedOut || aborted) return;
    if (reason === "timeout") timedOut = true;
    if (reason === "abort") aborted = true;
    terminateProcessTree(child, "SIGTERM");
    killTimer ??= setTimeout(() => terminateProcessTree(child, "SIGKILL"), options.killGraceMs ?? 3000);
    killTimer.unref?.();
  };

  const abortHandler = (): void => requestTermination("abort");
  if (options.signal?.aborted) {
    requestTermination("abort");
  } else {
    options.signal?.addEventListener("abort", abortHandler, { once: true });
  }

  if (options.timeoutMs && options.timeoutMs > 0) {
    timeout = setTimeout(() => requestTermination("timeout"), options.timeoutMs);
    timeout.unref?.();
  }

  try {
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve([code, signal]));
    });
    stdout += stdoutDecoder.end();
    stderr += stderrDecoder.end();
    return { stdout, stderr, code, signal, timedOut, aborted };
  } finally {
    if (timeout) clearTimeout(timeout);
    if (killTimer) clearTimeout(killTimer);
    options.signal?.removeEventListener("abort", abortHandler);
  }
}

export function terminateProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-pid, signal);
      return;
    }
  } catch {
    // Fall back to killing the direct child below.
  }
  try {
    child.kill(signal);
  } catch {
    // The process may have already exited.
  }
}

export function extractJsonLines(raw: string): unknown[] {
  const events: unknown[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Ignore non-JSON progress lines.
    }
  }
  return events;
}

export type JsonLineAccumulator = {
  push(chunk: string): void;
  end(): void;
};

export function createJsonLineAccumulator(onEvent: (event: unknown) => void): JsonLineAccumulator {
  let pending = "";

  const emitLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      onEvent(JSON.parse(trimmed));
    } catch {
      // Ignore non-JSON progress lines. The complete stdout remains available
      // to the final result/error parser.
    }
  };

  return {
    push(chunk: string): void {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) emitLine(line);
    },
    end(): void {
      emitLine(pending);
      pending = "";
    }
  };
}

export function stripAnsi(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(
    /\u001b(?:\[[0-9;?]*[A-Za-z]|\][^\u0007]*\u0007|[()][A-Z0-9]|[ -\/]*[0-~])/g,
    ""
  );
}

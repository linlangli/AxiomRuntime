import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { clean, matches } from "../dist/cli/tui/picker.js";

test("terminal search matches words across category and task, strips terminal controls from labels", () => {
  const entry = { label: "用量导出", detail: "运行记录", keywords: "CSV JSON" };
  assert.equal(matches(entry, "csv 记录"), true);
  assert.equal(matches(entry, "ssh"), false);
  assert.equal(clean("\x1b[2J名称\n下一行"), "名称 下一行");
});

test(
  "terminal console restores input and returns to its section after running an action",
  { timeout: 12000 },
  async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "axiom-tui-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    // A TTY-shaped pipe makes the keystroke sequence deterministic on every platform.
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    process.stdin.isTTY = process.stdout.isTTY = true;
    process.stdin.setRawMode = raw => { process.stdin.isRaw = raw; };
    process.stdout.columns = 90;
    process.stdout.rows = 24;
    process.argv = [process.execPath, "ai", "tui"];
    process.on("exit", () => { if (process.stdin.isRaw) process.exitCode = 3; });
    await import("./dist/cli/index.js");
  `,
      ],
      { env: { ...process.env, AI_GATEWAY_HOME: root, NO_COLOR: "1" } },
    );
    t.after(() => child.kill());
    const exit = once(child, "exit");
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    async function screen(needle) {
      while (!output.includes(needle)) {
        await Promise.race([
          once(child.stdout, "data"),
          exit.then(() => {
            throw new Error("Premature exit");
          }),
        ]);
      }
      output = "";
    }
    await screen("控制台");
    child.stdin.write("版本");
    await screen("搜索  版本");
    child.stdin.write("\r");
    await screen("按回车返回");
    child.stdin.write("\r");
    await screen("维护与诊断");
    child.stdin.write("\x1b");
    await screen("控制台");
    child.stdin.write("\x1b");
    assert.equal((await exit)[0], 0);
  },
);

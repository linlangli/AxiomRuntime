import type { readChatAccountQuota } from "../../core/integrations/codex-accounts.js";
import { clean, terminalWidth } from "./picker.js";

type AccountQuota = Awaited<ReturnType<typeof readChatAccountQuota>>;
type QuotaWindow = AccountQuota["limits"][number]["windows"][number];

function windowLabel({ durationMinutes, slot }: QuotaWindow) {
  if (durationMinutes === null) return slot === "primary" ? "主要窗口" : "次要窗口";
  if (durationMinutes % 1440 === 0) return `${durationMinutes / 1440} 天`;
  if (durationMinutes % 60 === 0) return `${durationMinutes / 60} 小时`;
  return `${durationMinutes} 分钟`;
}

export function formatAccountQuota(quota: AccountQuota, columns: number) {
  const date = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "medium" });
  const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
  const groups = quota.limits.map((limit) => ({
    name: limit.limitId === "codex" && limit.name === "codex" ? "Codex" : clean(limit.name),
    rows: limit.windows.map((window) => [
      windowLabel(window),
      percent.format(window.remainingPercent / 100),
      window.resetsAt === null ? "未知" : date.format(window.resetsAt * 1000),
    ]),
  }));
  const headings = ["额度窗口", "剩余", "本地重置时间"];
  const widths = headings.map((heading, column) =>
    Math.max(terminalWidth(heading), ...groups.flatMap((group) => group.rows.map((row) => terminalWidth(row[column])))),
  );
  const gap = "   ";
  const tableWidth = widths.reduce((total, width) => total + width, gap.length * (headings.length - 1));
  const tableFits = columns > tableWidth + 2;
  const tableRow = ([window, remaining, reset]: string[]) =>
    "  " + window + " ".repeat(widths[0] - terminalWidth(window)) + gap
      + " ".repeat(widths[1] - terminalWidth(remaining)) + remaining + gap + reset;

  const lines = ["  Codex 余额", `  ${clean(quota.label)}`];
  if (quota.ordinaryUsageAllowed === false) lines.push("", "  当前无法使用套餐内额度。");
  if (!groups.length) lines.push("", "  Codex 暂未提供该账号的额度窗口。");
  for (const group of groups) {
    lines.push("");
    if (groups.length > 1 || group.name !== "Codex") lines.push(`  ${group.name}`);
    if (tableFits) {
      lines.push(tableRow(headings), "  " + "─".repeat(tableWidth));
      lines.push(...group.rows.map(tableRow));
    } else {
      for (const [index, [window, remaining, reset]] of group.rows.entries()) {
        if (index > 0) lines.push("");
        lines.push(`  ${window}  ·  剩余 ${remaining}`, `  本地重置  ${reset}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

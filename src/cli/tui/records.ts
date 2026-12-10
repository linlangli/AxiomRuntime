import { writeFile } from "node:fs/promises";
import { syncCodexAppUsage } from "../../core/usage/codex-app-usage.js";
import { getWebDashboard } from "../../core/web/dashboard-service.js";
import { historyCsv, queryWebHistory } from "../../core/web/history-service.js";
import { expandHomePath } from "../../core/config/paths.js";
import { promptText } from "../prompts/prompt.js";
import { choice, required, show } from "./forms.js";
import { pick, type Entry } from "./picker.js";

export async function usageOverview() {
  const { usage } = await getWebDashboard();
  console.log(`累计 ${usage.totalTokens.toLocaleString()} Token · ${usage.unpricedEvents} 条记录缺少价格`);
  console.table(
    usage.providers.map((p) => ({
      "Provider / 账号": p.provider,
      Token: p.totalTokens.toLocaleString(),
      "已计价 USD": p.estimatedCostUsd.toFixed(4),
    })),
  );
}

export async function browse(kind: "usage" | "calls" | "logs") {
  if (kind !== "logs") await syncCodexAppUsage();
  const params = new URLSearchParams({ kind, limit: "15" });
  let offset = 0;
  while (true) {
    params.set("offset", String(offset));
    const page = await queryWebHistory(params);
    const rows = page.items as Record<string, unknown>[];
    const options: Entry<string>[] = rows.map((row, i) => ({
      value: String(i),
      label: [
        String(row.createdAt ?? row.lastEventAt ?? row.timestamp ?? "")
          .replace("T", " ")
          .slice(0, 19),
        row.provider ?? row.category ?? "归属未知",
        row.model ?? row.action,
        row.state,
        row.totalTokens == null ? "" : Number(row.totalTokens).toLocaleString() + " Token",
      ]
        .filter(Boolean)
        .join("  "),
      detail: String(row.message ?? row.source ?? "查看完整记录"),
    }));
    if (page.nextOffset !== null) options.push({ label: "下一页 →", value: "next" });
    if (offset) options.push({ label: "← 上一页", value: "prev" });
    options.push(
      { label: "筛选时间、Provider、关键词", value: "filter" },
      { label: "刷新", value: "refresh" },
      { label: "导出全部匹配记录", value: "export" },
      { label: "返回", value: "back" },
    );
    const action = await pick(
      `历史记录 · 共 ${page.total} 条 · 第 ${1 + Math.floor(offset / 15)} 页`,
      options,
    );
    if (action === "back") return;
    if (action === "next") offset = page.nextOffset!;
    else if (action === "prev") offset = Math.max(0, offset - 15);
    else if (action === "filter") {
      const period = await choice("时间范围", ["全部", "今天", "最近 7 天", "最近 30 天"]);
      const since = new Date();
      since.setHours(0, 0, 0, 0);
      since.setDate(since.getDate() - (period === "最近 7 天" ? 6 : period === "最近 30 天" ? 29 : 0));
      const provider = await promptText("Provider 或账号名称（空为全部）");
      const q = await promptText("关键词（空为全部）");
      params.set("since", period === "全部" ? "" : since.toISOString());
      params.set("provider", provider);
      params.set("q", q);
      offset = 0;
    } else if (action === "export") {
      const format = await choice("导出格式", ["csv", "json"]);
      const file = expandHomePath(await required("新文件路径（含扩展名）"));
      const all: object[] = [];
      const query = new URLSearchParams(params);
      query.set("limit", "1000");
      let next: number | null = 0;
      while (next !== null) {
        query.set("offset", String(next));
        const part = await queryWebHistory(query);
        all.push(...part.items);
        next = part.nextOffset;
      }
      await writeFile(file, format === "csv" ? historyCsv(all) : JSON.stringify(all, null, 2), {
        flag: "wx",
        mode: 0o600,
      });
      show(`已导出 ${all.length} 条到 ${file}`);
      await promptText("回车继续");
    } else if (action !== "refresh") {
      show(rows[Number(action)]);
      await promptText("回车继续");
    }
  }
}

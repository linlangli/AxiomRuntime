import { emitKeypressEvents, type Key } from "node:readline";
import { stdin, stdout } from "node:process";
import { stripVTControlCharacters } from "node:util";

export type Entry<T> = { label: string; value: T; detail?: string; keywords?: string; preview?: string[] };
export class MenuCancelled extends Error {}
export function clean(text: string) {
  return stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

function cellWidth(char: string) {
  if (/\p{Mark}/u.test(char)) return 0;
  return /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff01-\uff60]|\p{Extended_Pictographic}/u.test(
    char,
  )
    ? 2
    : 1;
}

function fit(text: string, width: number) {
  let result = "",
    used = 0;
  for (const char of clean(text)) {
    const size = cellWidth(char);
    if (used + size > width) break;
    result += char;
    used += size;
  }
  return result;
}

export function matches(entry: Entry<unknown>, query: string) {
  const haystack = [entry.label, entry.detail, entry.keywords].join(" ").toLowerCase();
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((word) => haystack.includes(word));
}

/** Own stdin and the alternate screen only while a menu is visible. */
export function pick<T>(title: string, entries: Entry<T>[], initial?: T, global?: Entry<T>[]): Promise<T> {
  const raw = stdin.isRaw;
  const colored = process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
  const style = (code: string, line: string) => (colored ? `\x1b[${code}m${line}\x1b[0m` : line);
  let query = "",
    searching = false,
    pos = Math.max(
      0,
      entries.findIndex((e) => e.value === initial),
    );
  const visible = () => (searching ? (global ?? entries).filter((e) => matches(e, query)) : entries);
  const pageSize = () => Math.max(1, (stdout.rows || 24) - 9);
  function render() {
    const list = visible(),
      width = Math.max(1, (stdout.columns || 80) - 2);
    const first = Math.max(0, Math.min(pos - Math.floor(pageSize() / 2), list.length - pageSize()));
    const selected = list[pos];
    const split = width >= 78 && Boolean(selected?.preview?.length);
    const leftWidth = Math.min(36, Math.floor(width * 0.38));
    const preview = [selected?.label ?? "", "", ...(selected?.preview ?? [])];
    const page = list.slice(first, first + pageSize());
    const rows = Array.from(
      { length: Math.min(pageSize(), Math.max(page.length, split ? preview.length : 0)) },
      (_, i) => {
        const entry = page[i],
          active = !!entry && i + first === pos;
        const row = fit(entry ? (active ? "  › " : "    ") + entry.label : "", split ? leftWidth : width);
        let line = active ? style("1;36", row) : row;
        if (split) {
          const cells = Array.from(row).reduce((sum, ch) => sum + cellWidth(ch), 0);
          line += " ".repeat(leftWidth - cells) + style("2", "│  ");
          line += style(i === 0 ? "1" : "2", fit(preview[i] ?? "", width - leftWidth - 3));
        }
        return line;
      },
    );
    const lines = [
      style("1;36", fit("  AxiomRuntime", width)),
      fit("  " + title, width),
      style("2", "─".repeat(Math.min(width, 76))),
      fit(searching ? "  搜索  " + query + "▏" : "  " + (pos + 1) + " / " + list.length, width),
      ...rows,
      ...(list.length ? [] : ["  没有匹配项"]),
      "",
      style("2", fit("  " + (selected?.detail ?? ""), width)),
      style("2", fit("  ↑↓ 选择   Enter 打开   / 搜索   Esc 返回", width)),
    ];
    stdout.write("\x1b[H\x1b[2J" + lines.slice(0, stdout.rows || 24).join("\r\n"));
  }
  return new Promise<T>((resolve, reject) => {
    function restore() {
      process.off("exit", restore);
      stdin.off("keypress", keypress);
      stdin.off("end", end);
      stdout.off("resize", render);
      stdin.setRawMode(Boolean(raw));
      stdin.pause();
      stdout.write("\x1b[?25h\x1b[?1049l");
    }
    function finish(entry?: Entry<T>) {
      restore();
      if (entry) resolve(entry.value);
      else reject(new MenuCancelled());
    }
    const end = () => finish();
    function keypress(input: string | undefined, key: Key = {}) {
      const list = visible();
      if (key.ctrl && (key.name === "c" || key.name === "d")) return finish();
      if (key.name === "escape") {
        if (!searching) return finish();
        searching = false;
        query = "";
        pos = 0;
      } else if (key.name === "return") {
        if (list[pos]) return finish(list[pos]);
      } else if (key.name === "up") pos = Math.max(0, pos - 1);
      else if (key.name === "down") pos = Math.max(0, Math.min(list.length - 1, pos + 1));
      else if (key.name === "pageup") pos = Math.max(0, pos - pageSize());
      else if (key.name === "pagedown") pos = Math.max(0, Math.min(list.length - 1, pos + pageSize()));
      else if (key.name === "backspace" && searching) {
        query = Array.from(query).slice(0, -1).join("");
        pos = 0;
      } else if (input && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(input)) {
        if (searching || input !== "/") query += input;
        searching = true;
        pos = 0;
      } else return;
      render();
    }
    process.once("exit", restore);
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.on("keypress", keypress);
    stdin.once("end", end);
    stdout.on("resize", render);
    stdin.resume();
    stdout.write("\x1b[?1049h\x1b[?25l");
    render();
  });
}

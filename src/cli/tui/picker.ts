import { emitKeypressEvents, type Key } from "node:readline";
import { stdin, stdout } from "node:process";
import { stripVTControlCharacters } from "node:util";

export type Entry<T> = { label: string; value: T; detail?: string; keywords?: string; children?: Entry<T>[] };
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

export function terminalWidth(text: string) {
  return Array.from(clean(text)).reduce((width, char) => width + cellWidth(char), 0);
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
export function pick<T>(title: string, entries: Entry<T>[], initial?: T, global?: Entry<T>[], initialChild?: T): Promise<T> {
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
  let childPos: number | undefined;
  if (initialChild !== undefined) {
    const index = entries[pos]?.children?.findIndex((entry) => entry.value === initialChild) ?? -1;
    if (index >= 0) childPos = index;
  }
  const children = () => entries[pos]?.children ?? [];
  const childList = () => searching ? children().filter(entry => matches(entry, query)) : children();
  const visibleStart = (index: number, length: number) =>
    Math.max(0, Math.min(index - Math.floor(pageSize() / 2), length - pageSize()));
  function render() {
    const inChild = childPos !== undefined;
    const left = inChild ? entries : visible();
    const parent = left[pos];
    const right = inChild ? childList() : parent?.children ?? [];
    const width = Math.max(1, (stdout.columns || 80) - 2);
    const split = width >= 78 && Boolean(parent?.children?.length);
    const paneWidth = Math.min(36, Math.floor(width * 0.38));
    const firstLeft = visibleStart(pos, left.length);
    const firstRight = visibleStart(childPos ?? 0, right.length);
    const leftRows = left.slice(firstLeft, firstLeft + pageSize());
    const rightRows = right.slice(firstRight, firstRight + pageSize());
    const drawRow = (entry: Entry<T> | undefined, active: boolean, size: number) =>
      fit(entry ? (active ? "  › " : "    ") + entry.label : "", size);
    const rows = split
      ? Array.from({ length: Math.max(leftRows.length, rightRows.length, 1) }, (_, i) => {
          const activeLeft = i + firstLeft === pos;
          const row = drawRow(leftRows[i], activeLeft, paneWidth);
          const cells = terminalWidth(row);
          const activeRight = inChild && i + firstRight === childPos;
          const child = drawRow(rightRows[i], activeRight, width - paneWidth - 3);
          return (activeLeft ? style(inChild ? "2" : "1;36", row) : row)
            + " ".repeat(paneWidth - cells) + style("2", "│  ")
            + (activeRight ? style("1;36", child) : child);
        })
      : (inChild ? rightRows : leftRows).map((entry, i) => {
          const active = inChild ? i + firstRight === childPos : i + firstLeft === pos;
          const row = drawRow(entry, active, width);
          return active ? style("1;36", row) : row;
        });
    const focused = inChild ? right[childPos!] : parent;
    const list = inChild ? right : left;
    const hints = inChild ? "↑↓ 选择  Enter 确定  ←/Esc 返回  / 搜索"
      : parent?.children?.length ? "↑↓ 选择  →/Enter 进入  / 搜索  Esc 退出"
      : "↑↓ 选择  Enter 打开  / 搜索  Esc 返回";
    const lines = [
      style("1;36", fit("  AxiomRuntime", width)),
      fit("  " + (inChild ? title + "  /  " + parent?.label : title), width),
      style("2", "─".repeat(Math.min(width, 76))),
      fit(searching ? "  搜索  " + query + "▏" : "  " + ((childPos ?? pos) + 1) + " / " + list.length, width),
      ...rows,
      ...(list.length ? [] : ["  没有匹配项"]),
      "",
      style("2", fit("  " + (focused?.detail ?? ""), width)),
      style("2", fit("  " + hints, width)),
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
      const inChild = childPos !== undefined;
      const list = inChild ? childList() : visible();
      const index = childPos ?? pos;
      function select(next: number) {
        const bounded = Math.max(0, Math.min(list.length - 1, next));
        if (inChild) childPos = bounded; else pos = bounded;
      }
      if (key.ctrl && (key.name === "c" || key.name === "d")) return finish();
      if (key.name === "escape" || (key.name === "left" && inChild)) {
        if (searching) {
          searching = false;
          query = "";
          select(0);
        } else if (inChild) childPos = undefined;
        else return finish();
      } else if (key.name === "return" || key.name === "right") {
        const entry = list[index];
        if (!inChild && entry?.children?.length) childPos = 0;
        else if (key.name === "return" && entry) return finish(entry);
      } else if (key.name === "up") select(index - 1);
      else if (key.name === "down") select(index + 1);
      else if (key.name === "pageup") select(index - pageSize());
      else if (key.name === "pagedown") select(index + pageSize());
      else if (key.name === "backspace" && searching) {
        query = Array.from(query).slice(0, -1).join("");
        select(0);
      } else if (input && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(input)) {
        if (searching || input !== "/") query += input;
        searching = true;
        select(0);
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

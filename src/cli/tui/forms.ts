import { promptConfirm, promptText } from "../prompts/prompt.js";
import { clean, MenuCancelled, pick } from "./picker.js";

export const choice = <T extends string>(title: string, values: readonly T[]) =>
  pick(
    title,
    values.map((value) => ({ label: value || "使用工具默认值", value })),
  );
export async function required(title: string, secret = false) {
  const value = await promptText(title, { secret });
  if (!value) throw new MenuCancelled();
  return value;
}
export async function confirm(title: string) {
  if (!(await promptConfirm(title))) throw new MenuCancelled();
}
export function show(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  console.log(text.split("\n").map(clean).join("\n"));
}

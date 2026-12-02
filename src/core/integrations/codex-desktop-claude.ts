import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { imageSize } from "image-size";
import { isRecord } from "../utils/is-record.js";

type Json = Record<string, unknown>;
type ToolName = { name: string; namespace?: string };
type BlockState = { item: Json; index: number; text: string; tool: boolean };

export class DesktopClaudeInputError extends Error {}

export function buildClaudeMessages(request: Json) {
  if (request.previous_response_id || request.conversation || request.stream === false) {
    throw new DesktopClaudeInputError("Claude requires streamed Responses requests with full input history.");
  }
  const system = typeof request.instructions === "string" ? [request.instructions] : [];
  const messages: { role: string; content: Json[] }[] = [];
  const names = new Map<string, ToolName>();
  const tools: Json[] = [];
  const calls = new Set<string>();
  const toolName = (name: string, namespace?: string) => {
    const wire = namespace ? `${namespace}__${name}` : name;
    const existing = names.get(wire);
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(wire) || (existing && (existing.name !== name || existing.namespace !== namespace))) {
      throw new DesktopClaudeInputError("Unsupported or ambiguous Claude tool name.");
    }
    names.set(wire, namespace ? { name, namespace } : { name });
    return wire;
  };
  const addTool = (tool: unknown, namespace?: string) => {
    if (!isRecord(tool) || tool.type !== "function" || typeof tool.name !== "string") return;
    tools.push({ name: toolName(tool.name, namespace), description: tool.description, input_schema: tool.parameters ?? { type: "object", properties: {} } });
  };
  if (Array.isArray(request.tools)) for (const tool of request.tools) {
    if (isRecord(tool) && tool.type === "namespace" && typeof tool.name === "string" && Array.isArray(tool.tools)) {
      for (const nested of tool.tools) addTool(nested, tool.name);
    } else addTool(tool);
  }
  const append = (role: string, blocks: Json[]) => {
    if (!blocks.length) return;
    const last = messages.at(-1);
    if (last?.role !== role) messages.push({ role, content: blocks });
    else if (blocks[0]?.type === "tool_result") {
      const firstNonResult = last.content.findIndex(block => block.type !== "tool_result");
      last.content.splice(firstNonResult === -1 ? last.content.length : firstNonResult, 0, ...blocks);
    } else last.content.push(...blocks);
  };
  const input = typeof request.input === "string" ? [{ role: "user", content: request.input }] : request.input;
  if (!Array.isArray(input)) throw new DesktopClaudeInputError("Claude requires a Responses input.");
  for (const item of input) {
    if (!isRecord(item)) throw new DesktopClaudeInputError("Unsupported Claude input item.");
    if (item.type === "reasoning") continue;
    if (item.type === "function_call" && typeof item.name === "string" && typeof item.call_id === "string" && item.call_id) {
      let args: unknown;
      try { args = typeof item.arguments === "string" ? JSON.parse(item.arguments) : undefined; } catch { /* invalid arguments */ }
      if (!isRecord(args)) throw new DesktopClaudeInputError("Claude function arguments must be a JSON object.");
      if (calls.has(item.call_id)) throw new DesktopClaudeInputError("Duplicate Claude tool call ID in history.");
      calls.add(item.call_id);
      append("assistant", [{ type: "tool_use", id: item.call_id, name: toolName(item.name, typeof item.namespace === "string" ? item.namespace : undefined), input: args }]);
    } else if (item.type === "function_call_output" && typeof item.call_id === "string" && calls.delete(item.call_id)) {
      append("user", [{ type: "tool_result", tool_use_id: item.call_id, content: contentBlocks(item.output, true) }]);
    } else if (item.type === "custom_tool_call" || item.type === "custom_tool_call_output") {
      append(item.type === "custom_tool_call" ? "assistant" : "user", [{ type: "text", text: `Prior Codex ${item.type} (reference only): ${JSON.stringify(item.type === "custom_tool_call" ? { name: item.name, input: item.input } : { output: item.output })}` }]);
    } else if (item.type === "message" || item.type === undefined) {
      const blocks = contentBlocks(item.content, item.role === "user");
      if (item.role === "system" || item.role === "developer") system.push(...blocks.map(block => String(block.text)));
      else if (item.role === "assistant" || item.role === "user") append(item.role, blocks);
      else throw new DesktopClaudeInputError("Unsupported Claude message role.");
    } else throw new DesktopClaudeInputError("Unsupported Claude history item or tool result without a matching call.");
  }
  if (!messages.length || calls.size) throw new DesktopClaudeInputError("Claude requires non-empty history and completed tool calls.");
  const choice = request.tool_choice;
  const toolChoice = choice === "required" ? { type: "any" } : choice === "none" ? { type: "none" } :
    isRecord(choice) && choice.type === "function" && typeof choice.name === "string" ? { type: "tool", name: toolName(choice.name, typeof choice.namespace === "string" ? choice.namespace : undefined) } : { type: "auto" };
  const maxTokens = typeof request.max_output_tokens === "number" && Number.isSafeInteger(request.max_output_tokens) && request.max_output_tokens > 0 ? request.max_output_tokens : 8192;
  return { names, body: { model: request.model, messages, stream: true, max_tokens: maxTokens, ...(system.length ? { system: system.join("\n\n") } : {}),
    ...(tools.length ? { tools, tool_choice: { ...toolChoice, ...(request.parallel_tool_calls === false && toolChoice.type !== "none" ? { disable_parallel_tool_use: true } : {}) } } : {}) } };
}

function contentBlocks(value: unknown, allowImages: boolean): Json[] {
  if (typeof value === "string") return [{ type: "text", text: value || " " }];
  if (!Array.isArray(value)) throw new DesktopClaudeInputError("Unsupported Claude message content.");
  return value.map(part => {
    if (allowImages && isRecord(part) && part.type === "input_image") return imageBlock(part.image_url);
    if (!isRecord(part) || !["text", "input_text", "output_text"].includes(String(part.type)) || typeof part.text !== "string") {
      throw new DesktopClaudeInputError("Unsupported Claude message content; images must be in user messages or tool results.");
    }
    return { type: "text", text: part.text || " " };
  });
}

function imageBlock(url: unknown): Json {
  const match = typeof url === "string" && /^data:(image\/(png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(url);
  if (!match || match[3].length % 4 !== 0) {
    throw new DesktopClaudeInputError("Claude requires an embedded PNG, JPEG, GIF or WebP image. Attach a local image in Codex; URLs and file IDs are not supported.");
  }
  const [, mediaType, format, data] = match;
  const bytes = data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
  if (bytes > 5 * 1024 * 1024) throw new DesktopClaudeInputError("Claude image exceeds the 5 MiB gateway limit.");
  let type: string | undefined;
  try { type = imageSize(Buffer.from(data, "base64")).type; }
  catch { throw new DesktopClaudeInputError("Claude image data is invalid."); }
  const expected = format.toLowerCase() === "jpeg" ? "jpg" : format.toLowerCase();
  if (type !== expected) throw new DesktopClaudeInputError("Claude image data does not match its declared format.");
  return { type: "image", source: { type: "base64", media_type: mediaType.toLowerCase(), data } };
}

async function* readEvents(body: NonNullable<Response["body"]>): AsyncGenerator<Json> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    let separator: RegExpExecArray | null;
    while ((separator = /\r?\n\r?\n/.exec(pending))) {
      const frame = pending.slice(0, separator.index);
      pending = pending.slice(separator.index + separator[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (data && data !== "[DONE]") {
        const event: unknown = JSON.parse(data);
        if (isRecord(event)) yield event;
      }
    }
    if (pending.length > 8 * 1024 * 1024) throw new Error("Claude stream frame too large.");
  }
}

export async function* claudeResponsesEvents(body: NonNullable<Response["body"]>, model: string, names: Map<string, ToolName>): AsyncGenerator<Json> {
  const id = `resp_${randomUUID().replaceAll("-", "")}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const output: Json[] = [];
  const blocks = new Map<number, BlockState>();
  const usage: Json = {};
  let sequence = 0;
  let stopReason: unknown;
  let started = false;
  const event = (type: string, data: Json) => ({ type, sequence_number: sequence++, ...data });
  const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
  const response = (status: string, extra: Json = {}) => {
    const cached = number(usage.cache_read_input_tokens);
    const input = number(usage.input_tokens) + number(usage.cache_creation_input_tokens) + cached;
    const generated = number(usage.output_tokens);
    return { id, object: "response", created_at: createdAt, model, status, output: status === "in_progress" ? [] : output,
      error: null, incomplete_details: null, usage: status === "in_progress" ? null : { input_tokens: input, output_tokens: generated, total_tokens: input + generated, input_tokens_details: { cached_tokens: cached }, output_tokens_details: { reasoning_tokens: 0 } }, ...extra };
  };
  try {
    for await (const part of readEvents(body)) {
      if (part.type === "error") throw new Error("Claude upstream stream error.");
      if (part.type === "message_start" && isRecord(part.message) && !started) {
        started = true;
        if (isRecord(part.message.usage)) Object.assign(usage, part.message.usage);
        yield event("response.created", { response: response("in_progress") });
      } else if (part.type === "content_block_start" && typeof part.index === "number" && isRecord(part.content_block)) {
        const block = part.content_block;
        const tool = block.type === "tool_use";
        if (!tool && block.type !== "text") continue;
        const itemId = `${tool ? "fc" : "msg"}_${id.slice(5)}_${part.index}`;
        const named = typeof block.name === "string" ? names.get(block.name) : undefined;
        if (tool && (!named || typeof block.id !== "string" || !block.id)) throw new Error("Unknown Claude tool call.");
        const item = tool ? { type: "function_call", id: itemId, status: "in_progress", call_id: block.id, ...named, arguments: "" } :
          { type: "message", id: itemId, status: "in_progress", role: "assistant", content: [] };
        const index = output.push(item) - 1;
        blocks.set(part.index, { item, index, text: tool ? (isRecord(block.input) && Object.keys(block.input).length ? JSON.stringify(block.input) : "") : String(block.text ?? ""), tool });
        yield event("response.output_item.added", { output_index: index, item });
        if (!tool) yield event("response.content_part.added", { output_index: index, item_id: itemId, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      } else if (part.type === "content_block_delta" && typeof part.index === "number" && isRecord(part.delta)) {
        const block = blocks.get(part.index);
        if (!block) continue;
        const delta = block.tool && part.delta.type === "input_json_delta" ? part.delta.partial_json : !block.tool && part.delta.type === "text_delta" ? part.delta.text : undefined;
        if (typeof delta !== "string") continue;
        block.text += delta;
        yield event(block.tool ? "response.function_call_arguments.delta" : "response.output_text.delta", { output_index: block.index, item_id: block.item.id, ...(!block.tool ? { content_index: 0 } : {}), delta });
      } else if (part.type === "content_block_stop" && typeof part.index === "number") {
        const block = blocks.get(part.index);
        if (!block) continue;
        blocks.delete(part.index);
        const fields = { output_index: block.index, item_id: block.item.id };
        let done: Json;
        if (block.tool) {
          const args = block.text || "{}";
          if (!isRecord(JSON.parse(args))) throw new Error("Invalid Claude tool arguments.");
          yield event("response.function_call_arguments.done", { ...fields, arguments: args });
          done = { ...block.item, status: "completed", arguments: args };
        } else {
          const text = { type: "output_text", text: block.text, annotations: [] };
          yield event("response.output_text.done", { ...fields, content_index: 0, text: block.text });
          yield event("response.content_part.done", { ...fields, content_index: 0, part: text });
          done = { ...block.item, status: "completed", content: [text] };
        }
        output[block.index] = done;
        yield event("response.output_item.done", { output_index: block.index, item: done });
      } else if (part.type === "message_delta") {
        if (isRecord(part.usage)) Object.assign(usage, part.usage);
        if (isRecord(part.delta)) stopReason = part.delta.stop_reason ?? stopReason;
      } else if (part.type === "message_stop" && started && !blocks.size) {
        if (stopReason === "max_tokens" || stopReason === "model_context_window_exceeded" || stopReason === "refusal") {
          yield event("response.incomplete", { response: response("incomplete", { incomplete_details: { reason: stopReason === "refusal" ? "content_filter" : "max_output_tokens" } }) });
        } else if (stopReason === "end_turn" || stopReason === "tool_use" || stopReason === "stop_sequence") {
          yield event("response.completed", { response: response("completed") });
        } else throw new Error("Unsupported Claude stop reason.");
        return;
      }
    }
  } catch { /* translated to the same safe stream error as a premature disconnect */ }
  yield event("error", { code: "claude_stream_error", message: "Claude stream failed or ended before completion.", param: null });
}

export function claudeResponsesStream(body: NonNullable<Response["body"]>, model: string, names: Map<string, ToolName>) {
  return Readable.toWeb(Readable.from((async function* () {
    for await (const event of claudeResponsesEvents(body, model, names)) yield Buffer.from(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  })()));
}

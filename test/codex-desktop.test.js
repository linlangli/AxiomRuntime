import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { once } from "node:events";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { Response } from "undici";
import { parse } from "smol-toml";
import { desktopDir, desktopRoutes, desktopSecret, getDesktopGatewayStatus, registerDesktopGateway } from "../dist/core/integrations/codex-desktop.js";
import { writeProviders } from "../dist/core/config/providers-store.js";
import { desktopHandler } from "../dist/server/codex-desktop.js";
import { createDesktopGatewayService } from "../dist/server/codex-desktop-service.js";
import { buildClaudeMessages, claudeResponsesEvents } from "../dist/core/integrations/codex-desktop-claude.js";
import { startLocalWebServer } from "../dist/web/local-server.js";

test("Claude catalog and paid probes are separate, and CLI and Web share verification state", async context => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-desktop-models-"));
  const env = { ...process.env };
  process.env.AI_GATEWAY_HOME = path.join(root, "runtime");
  process.env.CODEX_HOME = path.join(root, "codex");
  let web;
  const calls = [];
  let directoryOnline = true;
  const upstream = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url.split("/").at(-1) === "models") {
      if (!directoryOnline) { response.writeHead(404).end(); return; }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [
        { id: "gpt-unit" }, ...["claude-sonnet-unit", "claude-missing", "claude-busy", "claude-haiku-unit"].map(id => ({ id }))
      ] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/messages") { response.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body);
    if (body.model === "claude-missing") { response.writeHead(404).end(); return; }
    if (body.model === "claude-busy") { response.writeHead(503).end(); return; }
    const probingTool = body.tool_choice?.type === "tool";
    const block = probingTool ? { type: "tool_use", id: "tool_unit", name: "axiom_probe", input: {} } : { type: "text", text: "" };
    const frames = [
      { type: "message_start", message: {} },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta: probingTool ? { type: "input_json_delta", partial_json: "{}" } : { type: "text_delta", text: "42" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: probingTool ? "tool_use" : "end_turn" } },
      { type: "message_stop" }
    ];
    response.writeHead(200, { "content-type": "text/event-stream" }).end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""));
  });
  context.after(async () => {
    await web?.close();
    await new Promise(resolve => upstream.close(resolve));
    for (const key of ["AI_GATEWAY_HOME", "CODEX_HOME"]) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  await fs.mkdir(process.env.CODEX_HOME);
  const configPath = path.join(process.env.CODEX_HOME, "config.toml");
  const authPath = path.join(process.env.CODEX_HOME, "auth.json");
  await fs.writeFile(configPath, 'model_provider = "openai"\n');
  await fs.writeFile(authPath, "auth-unchanged");
  await writeProviders([{ name: "Test Claude", model: "gpt-unit", baseUrl: `http://127.0.0.1:${upstream.address().port}`, apiKey: "test-only", codexDesktop: true, level: 0, mode: "auto" }]);
  web = await startLocalWebServer();
  const url = new URL(web.url);
  const request = (endpoint, body, authorized = true) => fetch(`${url.origin}/api/codex/desktop/${endpoint}`, {
    method: body ? "POST" : "GET",
    headers: { ...authorized && { authorization: `Bearer ${url.hash.slice("#access=".length)}` }, origin: url.origin, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const name = "Test Claude";
  const catalogPath = `claude-models?name=${encodeURIComponent(name)}`;
  assert.equal((await request("scan-claude", { name, models: ["claude-sonnet-unit"] }, false)).status, 401);
  assert.deepEqual((await (await request(catalogPath)).json()).models, []);
  const catalog = await (await request("discover-claude", { name })).json();
  assert.equal(catalog.models.length, 4);
  assert.ok(catalog.models.every(item => !item.verified));
  assert.equal(calls.length, 0);
  directoryOnline = false;
  const fallback = await (await request("discover-claude", { name })).json();
  assert.deepEqual(fallback.models, catalog.models);
  assert.ok(fallback.catalogWarning);
  assert.equal((await request("scan-claude", { name, models: ["claude-sonnet-unit", "claude-invented"] })).status, 400);
  assert.equal(calls.length, 0);
  const scan = await (await request("scan-claude", { name, models: ["claude-sonnet-unit", "claude-missing", "claude-busy", "claude-sonnet-unit"] })).json();
  assert.deepEqual(scan.results.map(item => [item.model, item.status]), [
    ["claude-sonnet-unit", "verified"], ["claude-missing", "failed"], ["claude-busy", "unknown"]
  ]);
  assert.equal(calls.length, 4);
  const skipped = await (await request("scan-claude", { name, models: ["claude-sonnet-unit"] })).json();
  assert.deepEqual(skipped.results, [{ model: "claude-sonnet-unit", status: "skipped" }]);
  assert.equal(calls.length, 4);
  const cli = (...args) => promisify(execFile)(process.execPath, ["dist/cli/index.js", "codex-gateway", "provider", ...args, name]);
  assert.match((await cli("models")).stdout, /claude-sonnet-unit\s+已验证/);
  directoryOnline = true;
  assert.match((await cli("scan-claude")).stdout, /claude-haiku-unit：已验证/);
  assert.deepEqual((await desktopRoutes()).filter(route => route.claude).map(route => route.model).sort(), ["claude-haiku-unit", "claude-sonnet-unit"]);
  assert.equal(await fs.readFile(configPath, "utf8"), 'model_provider = "openai"\n');
  assert.equal(await fs.readFile(authPath, "utf8"), "auth-unchanged");
});

test("Claude adaptation preserves tool namespaces and does not report interrupted streams as successful", async () => {
  const request = buildClaudeMessages({ model: "claude-fixture", input: "Fixture", tools: [{ type: "namespace", name: "fixture", tools: [
    { type: "function", name: "read", parameters: { type: "object" } }, { type: "custom", name: "grammar" }
  ] }] });
  assert.deepEqual(request.body.tools, [{ name: "fixture__read", description: undefined, input_schema: { type: "object" } }]);
  const frames = [{ type: "message_start", message: {} }, { type: "content_block_start", index: 0,
    content_block: { type: "tool_use", id: "toolu_fixture", name: "fixture__read", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index: 0 }];
  const events = [];
  for await (const event of claudeResponsesEvents(new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")).body, "claude-fixture", request.names)) events.push(event);
  const item = events.find(event => event.type === "response.output_item.done").item;
  assert.equal(item.name, "read");
  assert.equal(item.namespace, "fixture");
  assert.equal(item.call_id, "toolu_fixture");
  assert.equal(events.at(-1).type, "error");
  assert.throws(() => buildClaudeMessages({ input: [{ type: "function_call_output", call_id: "missing", output: "value" }] }), /matching call/);
  assert.throws(() => buildClaudeMessages({ input: "partial", previous_response_id: "resp_foreign" }), /full input history/);
});

test("Claude translates embedded images in messages and tool results without resolving URLs or file IDs", () => {
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
  const image = { type: "input_image", image_url: `data:image/png;base64,${data}` };
  const translated = { type: "image", source: { type: "base64", media_type: "image/png", data } };
  const result = buildClaudeMessages({ input: [
    { role: "user", content: [{ type: "input_text", text: "Describe this." }, image] },
    { type: "function_call", name: "fixture", arguments: "{}", call_id: "call_fixture" },
    { type: "function_call_output", call_id: "call_fixture", output: [image] }
  ] });
  assert.deepEqual(result.body.messages[0].content[1], translated);
  assert.deepEqual(result.body.messages[2].content[0], { type: "tool_result", tool_use_id: "call_fixture", content: [translated] });
  const convert = part => buildClaudeMessages({ input: [{ role: "user", content: [part] }] });
  for (const invalid of [{ image_url: "https://example.com/image.png" }, { image_url: "file:///tmp/image.png" }, { file_id: "file_fixture" }]) {
    assert.throws(() => convert({ type: "input_image", ...invalid }), /embedded/);
  }
  assert.throws(() => convert({ ...image, image_url: image.image_url.replace("image/png", "image/jpeg") }), /declared format/);
  assert.throws(() => convert({ ...image, image_url: "data:image/png;base64,YmFk" }), /invalid/);
  assert.throws(() => convert({ ...image, image_url: "data:image/png;base64," + Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64") }), /5 MiB/);
});

test("desktop registration, reversible config, scoped catalog and turn routing", async context => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-desktop-"));
  const originalEnv = { ...process.env };
  process.env.AI_GATEWAY_HOME = path.join(root, "runtime");
  process.env.CODEX_HOME = path.join(root, "codex");
  context.after(async () => {
    for (const key of ["AI_GATEWAY_HOME", "CODEX_HOME"]) {
      if (originalEnv[key] === undefined) delete process.env[key]; else process.env[key] = originalEnv[key];
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(process.env.CODEX_HOME);
  const file = path.join(process.env.CODEX_HOME, "config.toml");
  const original = '# unchanged\nmodel_provider = "openai"\n[proxy]\nurl = "http://127.0.0.1:7890"\n';
  await fs.writeFile(file, original);
  const auth = path.join(process.env.CODEX_HOME, "auth.json");
  await fs.writeFile(auth, "do not touch");
  const secret = await desktopSecret();
  await registerDesktopGateway(secret);
  await registerDesktopGateway(secret);
  const config = parse(await fs.readFile(file, "utf8"));
  assert.equal(config.model_provider, "axiom-desktop");
  assert.equal(config.model_providers["axiom-desktop"].requires_openai_auth, true);
  const [backup] = (await fs.readdir(desktopDir())).filter(name => name.startsWith("recovery-"));
  execFileSync("bash", [path.join(desktopDir(), backup, "恢复 Codex.command")]);
  assert.equal(await fs.readFile(file, "utf8"), original);
  assert.equal(await fs.readFile(auth, "utf8"), "do not touch");
  await fs.writeFile(path.join(desktopDir(), backup, "config.toml"), "damaged");
  assert.throws(() => execFileSync("bash", [path.join(desktopDir(), backup, "恢复 Codex.command")], { stdio: "pipe" }));
  assert.equal(await fs.readFile(file, "utf8"), original);
  const provider = { name: "Relay", model: "gpt-unit", baseUrl: "https://relay.example/v1", apiKey: "relay-only", level: 0, mode: "auto", codexDesktop: true };
  await writeProviders([provider, { ...provider, name: "Hidden", codexDesktop: false }]);
  const [route] = await desktopRoutes();
  const calls = [];
  let catalogFailure;
  const server = http.createServer(desktopHandler(secret, async (url, options) => {
    calls.push({ url: String(url), ...options });
    if (String(url).includes("/models") && catalogFailure) {
      if (catalogFailure === "offline") throw new Error("Network unavailable");
      return Response.json({ error: { type: "usage_limit_reached" } }, { status: catalogFailure });
    }
    if (String(url).startsWith("https://relay.example/") && JSON.parse(options.body).input?.some(item => item.type === "function_call_output" && !item.call_id)) {
      return Response.json({ error: "function_call_output requires call_id on HTTP requests" }, { status: 400 });
    }
    return Response.json(String(url).includes("/models") ? { models: [{ slug: provider.model, display_name: "Official" }] } : { output: [] });
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const request = (endpoint, body, key = secret, authenticated = true) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, path: "/v1/" + endpoint,
      method: body ? "POST" : "GET", headers: { host: "127.0.0.1:48567", ...(authenticated ? { authorization: "Bearer official-only" } : {}),
        "chatgpt-account-id": "account", cookie: "private", "x-axiom-desktop": key } }, res => {
      let data = ""; res.on("data", chunk => { data += chunk; }); res.on("end", () => resolve([res.statusCode, JSON.parse(data)]));
    });
    req.on("error", reject); req.end(body && JSON.stringify(body));
  });
  assert.equal((await request("models", undefined, "invalid"))[0], 403);
  assert.equal(calls.length, 0);
  const [status, catalog] = await request("models?client_version=0.169.0");
  assert.equal(status, 200);
  assert.ok(calls.at(-1).dispatcher, "official catalog uses the configured Codex proxy");
  assert.deepEqual(catalog.models.map(model => model.slug), [provider.model, route.alias]);
  for (const failure of [403, 429, "offline"]) {
    catalogFailure = failure;
    const [localStatus, localCatalog] = await request("models");
    assert.equal(localStatus, 200);
    assert.deepEqual(localCatalog.models.map(model => model.slug), [route.alias]);
  }
  const beforeUnauthenticated = calls.length;
  const [localStatus, localCatalog] = await request("models", undefined, secret, false);
  assert.equal(localStatus, 200);
  assert.deepEqual(localCatalog.models.map(model => model.slug), [route.alias]);
  assert.equal((await request("responses", { model: provider.model }, secret, false))[0], 403);
  assert.equal((await request("responses", { model: route.alias }, "invalid", false))[0], 403);
  assert.equal(calls.length, beforeUnauthenticated);
  assert.equal((await request("responses", { model: route.alias }, secret, false))[0], 200);
  assert.deepEqual(calls.at(-1).headers, { "content-type": "application/json", Authorization: "Bearer relay-only" });
  for (const model of [provider.model, route.alias, provider.model]) {
    assert.equal((await request("responses", { model, input: ["history"] }))[0], 200);
    const call = calls.at(-1);
    assert.equal(call.redirect, "error");
    assert.deepEqual(JSON.parse(call.body), { model: provider.model, input: ["history"] });
    if (model === route.alias) {
      assert.equal(call.dispatcher, undefined, "Codex proxy does not affect third-party routing");
      assert.equal(call.url, "https://relay.example/v1/responses");
      assert.deepEqual(call.headers, { "content-type": "application/json", Authorization: "Bearer relay-only" });
    } else {
      assert.ok(call.dispatcher, "official inference uses the configured Codex proxy");
      assert.equal(call.url, "https://chatgpt.com/backend-api/codex/responses");
      assert.equal(call.headers.authorization, "Bearer official-only");
      assert.equal(call.headers["chatgpt-account-id"], "account");
      assert.equal(call.headers["x-axiom-desktop"], undefined);
    }
  }
  const pageOpen = { type: "function_call_output", name: "codex_apps_open_page", namespace: "agent", output: '{"page_id":null}', id: "app-event" };
  const pagePart = { ...pageOpen, name: "codex_apps_selected_page_part_2_of_3", call_id: null, output: "test-only snapshot", internal_chat_message_metadata_passthrough: { turn_id: "internal" } };
  const toolCall = { type: "function_call", name: "read_fixture", call_id: "call_fixture", arguments: "{}" };
  const toolOutput = { type: "function_call_output", call_id: "call_fixture", output: "fixture result" };
  const input = [pageOpen, toolCall, toolOutput, pagePart];
  for (const endpoint of ["responses", "responses/compact"]) {
    assert.equal((await request(endpoint, { model: route.alias, input }))[0], 200);
    const outgoing = JSON.parse(calls.at(-1).body).input;
    assert.deepEqual(outgoing.slice(1, 3), [toolCall, toolOutput]);
    for (const [index, source] of [[0, pageOpen], [3, pagePart]]) {
      const item = outgoing[index];
      assert.equal(item.type, "message");
      assert.equal(item.role, "user");
      assert.equal(item.content[0].type, "input_text");
      assert.deepEqual(JSON.parse(item.content[0].text.split("\n")[1]), { source: source.name, snapshot: source.output });
      assert.equal(item.id, undefined);
      assert.equal(item.internal_chat_message_metadata_passthrough, undefined);
    }
    assert.equal((await request(endpoint, { model: provider.model, input }))[0], 200);
    assert.deepEqual(JSON.parse(calls.at(-1).body).input, input);
  }
  assert.equal((await request("responses", { model: route.alias, input: [{ ...pageOpen, name: "unknown_tool" }] }))[0], 400);
  const callCount = calls.length;
  await writeProviders([{ ...provider, codexDesktop: false }]);
  assert.equal((await request("responses", { model: route.alias }))[0], 404);
  assert.equal(calls.length, callCount);
  catalogFailure = 429;
  assert.equal((await request("models"))[0], 429);
});

test("Web and CLI separate provider membership from the reversible desktop gateway switch", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-desktop-control-"));
  const previousHome = process.env.AI_GATEWAY_HOME;
  const previousCodex = process.env.CODEX_HOME;
  process.env.AI_GATEWAY_HOME = path.join(root, "runtime");
  process.env.CODEX_HOME = path.join(root, "codex");
  let web;
  try {
    await fs.mkdir(process.env.CODEX_HOME);
    const file = path.join(process.env.CODEX_HOME, "config.toml");
    const auth = path.join(process.env.CODEX_HOME, "auth.json");
    const original = 'model = "gpt-unit"\n[features]\nexample = true\n';
    await fs.writeFile(file, original);
    await fs.writeFile(auth, "test-only-auth");
    await writeProviders([{ name: "Nexus Test", model: "gpt-unit", baseUrl: "https://relay.example/v1", apiKey: "relay-only", level: 0, mode: "auto" }]);
    const cli = (...args) => spawnSync(process.execPath, ["dist/cli/index.js", "codex-gateway", ...args], { encoding: "utf8", env: { ...process.env, HOME: root } });
    web = await startLocalWebServer({ desktopService: createDesktopGatewayService({ platform: "darwin", home: root, run: async () => { throw Object.assign(new Error(), { code: 113 }); } }) });
    const url = new URL(web.url);
    const request = (endpoint, body) => fetch(`${url.origin}/api/codex/desktop${endpoint}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${url.hash.slice("#access=".length)}`, origin: url.origin, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    assert.deepEqual(await (await request("/gateway")).json(), { enabled: false, providerId: "openai", running: false, logPath: path.join(desktopDir(), "service.log") });
    assert.equal((await request("", { name: "Nexus Test", enabled: true })).status, 200);
    assert.match(cli("provider", "list").stdout, /Nexus Test\s+已接入/);
    assert.equal(await fs.readFile(file, "utf8"), original);
    const rejected = await request("/gateway", { enabled: true });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /HTTPS/);
    assert.equal(await fs.readFile(file, "utf8"), original);

    await registerDesktopGateway(await desktopSecret());
    assert.match(cli("status").stdout, /统一网关/);
    assert.equal(cli("off").status, 0);
    assert.equal((await (await request("/gateway")).json()).enabled, false);
    assert.equal(parse(await fs.readFile(file, "utf8")).features.example, true);
    assert.equal((await desktopRoutes())[0].provider.name, "Nexus Test");
    assert.equal(cli("provider", "off", "Nexus Test").status, 0);
    assert.deepEqual(await desktopRoutes(), []);

    await registerDesktopGateway(await desktopSecret());
    assert.equal((await request("/gateway", { enabled: false })).status, 200);
    assert.equal((await getDesktopGatewayStatus()).enabled, false);
    assert.equal(await fs.readFile(auth, "utf8"), "test-only-auth");
    await fs.writeFile(file, 'model_provider = "custom"\n');
    await assert.rejects(registerDesktopGateway(await desktopSecret()), /其他自定义/);
    assert.equal(cli("off").status, 0);
    assert.equal(await fs.readFile(file, "utf8"), 'model_provider = "custom"\n');
  } finally {
    await web?.close();
    if (previousHome === undefined) delete process.env.AI_GATEWAY_HOME; else process.env.AI_GATEWAY_HOME = previousHome;
    if (previousCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodex;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("managed Codex gateway follows explicit start/off, independent of Web lifetime", async context => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "axiom-desktop-launchd-"));
  const previous = { ...process.env };
  process.env.AI_GATEWAY_HOME = path.join(root, "runtime & spaces");
  process.env.CODEX_HOME = path.join(root, "codex");
  let web;
  context.after(async () => {
    await web?.close();
    for (const key of ["AI_GATEWAY_HOME", "CODEX_HOME"]) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  await fs.mkdir(process.env.CODEX_HOME);
  const config = path.join(process.env.CODEX_HOME, "config.toml");
  const auth = path.join(process.env.CODEX_HOME, "auth.json");
  const original = 'model_provider = "openai"\n[features]\nkeep_me = true\n';
  await fs.writeFile(config, original);
  await fs.writeFile(auth, "test-auth-not-a-secret");
  let loaded = false;
  let portOccupied = false;
  let healthy = true;
  let manifest;
  let starts = 0;
  let stops = 0;
  let failStop = false;
  const routeAtStop = [];
  const fakeCertificate = Buffer.from("test-cert");
  const options = {
    platform: "darwin", home: root, startupTimeout: 10,
    readTls: async () => ({ cert: fakeCertificate, key: Buffer.from("test-key") }),
    probe: async (cert, secret, pid) => healthy && cert === fakeCertificate && /^[a-f0-9]{64}$/.test(secret) && pid === "12345",
    portOccupied: async () => portOccupied,
    run: async ([action, target, file]) => {
      assert.match(target, /^gui\/\d+/);
      if (action === "print") {
        if (!loaded) throw Object.assign(new Error(), { code: 113 });
        return "\tpid = 12345\n";
      }
      if (action === "bootstrap") {
        manifest = file;
        starts += 1;
        loaded = true;
      } else if (action === "bootout") {
        routeAtStop.push(parse(await fs.readFile(config, "utf8")).model_provider);
        if (failStop) throw new Error("Cannot unload");
        stops += 1;
        loaded = false;
      }
      return "";
    }
  };
  const cli = createDesktopGatewayService(options);
  assert.equal((await cli.status()).running, false);
  portOccupied = true;
  await assert.rejects(cli.start(), /端口 48567 已被占用/);
  assert.equal(starts, 0);
  assert.equal(await fs.readFile(config, "utf8"), original);
  portOccupied = false;
  healthy = false;
  await assert.rejects(cli.start(), /健康检查/);
  assert.equal(stops, 1);
  await assert.rejects(fs.stat(manifest), { code: "ENOENT" });
  assert.equal(await fs.readFile(config, "utf8"), original);
  healthy = true;
  await fs.writeFile(config, 'model_provider = "custom"\n');
  await assert.rejects(cli.start(), /其他自定义/);
  await assert.rejects(fs.stat(manifest), { code: "ENOENT" });
  assert.equal(await fs.readFile(config, "utf8"), 'model_provider = "custom"\n');
  await fs.writeFile(config, original);

  const webService = createDesktopGatewayService(options);
  const startWeb = async () => {
    web = await startLocalWebServer({ desktopService: webService });
    const url = new URL(web.url);
    return body => fetch(`${url.origin}/api/codex/desktop/gateway`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${url.hash.slice("#access=".length)}`, origin: url.origin, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined
    });
  };
  let request = await startWeb();
  await cli.start();
  assert.equal((await (await request()).json()).running, true);
  await cli.start();
  assert.equal(starts, 3);
  const descriptor = await fs.readFile(manifest, "utf8");
  assert.match(descriptor, /codex-desktop-worker\.js/);
  assert.match(descriptor, /<key>RunAtLoad<\/key><true\/><key>KeepAlive<\/key><true\/>/);
  assert.match(descriptor, /runtime &amp; spaces/);
  assert.doesNotMatch(descriptor, /test-key|test-auth-not-a-secret/);
  assert.equal((await fs.stat(manifest)).mode & 0o777, 0o600);
  await web.close(); web = undefined;
  assert.equal((await cli.status()).running, true);
  failStop = true;
  await assert.rejects(cli.off(), /已退出网关路由/);
  assert.equal((await cli.status()).enabled, false);
  failStop = false;
  await cli.off();
  assert.equal((await cli.status()).running, false);
  assert.equal(routeAtStop.at(-1), "openai");
  await assert.rejects(fs.stat(manifest), { code: "ENOENT" });

  request = await startWeb();
  assert.equal((await request({ enabled: true })).status, 200);
  await web.close(); web = undefined;
  assert.equal((await cli.status()).running, true);
  request = await startWeb();
  assert.equal((await request({ enabled: false })).status, 200);
  assert.equal((await (await request()).json()).running, false);
  assert.equal(parse(await fs.readFile(config, "utf8")).features.keep_me, true);
  assert.equal(await fs.readFile(auth, "utf8"), "test-auth-not-a-secret");
});

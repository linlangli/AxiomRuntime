import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { Response } from 'undici';
import { desktopDir, desktopOrigin, desktopRoutes, desktopSecret, registerDesktopGateway } from '../dist/core/integrations/codex-desktop.js';
import { verifyDesktopClaudeModel } from '../dist/core/integrations/codex-desktop-claude-verification.js';
import { primaryAccount } from '../dist/core/integrations/codex-accounts.js';
import { writeProviders } from '../dist/core/config/providers-store.js';
import { desktopHandler } from '../dist/server/codex-desktop.js';

const binary = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';

test('bundled desktop backend switches from exhausted official quota to Responses relay and Claude over TLS', { skip: !existsSync(binary) }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-desktop-client-'));
  const originalEnv = { ...process.env };
  const config = path.join(home, '.codex');
  process.env.CODEX_HOME = config;
  process.env.AI_GATEWAY_HOME = path.join(home, 'runtime');
  const env = { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home, CODEX_HOME: config,
    AI_GATEWAY_HOME: process.env.AI_GATEWAY_HOME, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' };
  let server, child, timer;
  try {
    const tls = spawnSync('bash', ['scripts/setup-codex-desktop-tls.command'], { env, input: 'no\n', encoding: 'utf8' });
    assert.equal(tls.status, 1, 'must decline actual keychain changes');
    const cert = path.join(desktopDir(), 'localhost.pem');
    const secret = await desktopSecret();
    const models = [{ slug: 'gpt-unit', display_name: 'Official', description: 'Test', base_instructions: 'Help with coding.', shell_type: 'shell_command', supported_reasoning_levels: [{ effort: 'medium', description: 'Medium' }, { effort: 'high', description: 'High' }], default_reasoning_level: 'medium', supports_reasoning_effort_updates: true, visibility: 'list', supported_in_api: true, priority: 0, support_verbosity: false, truncation_policy: { mode: 'tokens', limit: 10000 }, experimental_supported_tools: [] }];
    const turns = [];
    let officialLimit = true;
    let rejectedOfficialRequests = 0;
    const claudeCalls = [];
    const claudeUpstream = async (url, options) => {
      assert.equal(String(url), 'https://claude.invalid/v1/messages');
      assert.deepEqual(options.headers, { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': 'claude-key' });
      const payload = JSON.parse(options.body);
      claudeCalls.push(payload);
      const last = payload.messages.at(-1).content[0];
      const tool = last.type !== 'tool_result';
      const events = [{ type: 'message_start', message: { usage: { input_tokens: 9, cache_read_input_tokens: 2 } } },
        { type: 'content_block_start', index: 0, content_block: tool ? { type: 'tool_use', id: 'toolu_fixture', name: 'axiom_probe', input: {} } : { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: '{}' } : { type: 'text_delta', text: last.content[0].text } },
        { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 3 } },
        { type: 'message_stop' }];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    };
    const jwt = payload => 'test.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.sig';
    const email = 'second@example.test';
    const secondaryToken = jwt({ exp: Date.now() / 1000 + 3600, 'https://api.openai.com/auth': { chatgpt_account_id: 'secondary' },
      'https://api.openai.com/profile': { email } });
    const secondary = await primaryAccount(secondaryToken, 'secondary');
    const extraHome = path.join(desktopDir(), 'accounts', secondary.id);
    await fs.mkdir(extraHome, { recursive: true });
    await fs.writeFile(path.join(extraHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {
      id_token: jwt({ email }), account_id: 'secondary', access_token: secondaryToken, refresh_token: 'refresh-fixture'
    } }));
    const handler = desktopHandler(secret, async (url, options) => {
      if (String(url).includes('/models')) return Response.json({ models });
      if (String(url).includes('/messages')) return claudeUpstream(url, options);
      const body = JSON.parse(options.body);
      if (String(url).startsWith('https://chatgpt.com/') && officialLimit) {
        assert.equal(options.headers['chatgpt-account-id'], 'primary');
        rejectedOfficialRequests++;
        return Response.json({ detail: { type: 'usage_limit_reached', message: 'Test quota exhausted' } }, { status: 429 });
      }
      const message = turns.length === 0 ? { id: 'fc_1', type: 'function_call', name: 'axiom_probe', arguments: '{}', call_id: 'call_test' } :
        { id: 'msg_' + turns.length, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ack-' + turns.length }] };
      turns.push({ url: String(url), headers: options.headers, body });
      const id = 'resp_' + turns.length;
      const events = [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', output_index: 0, item: message }, { type: 'response.completed', response: { id, output: [message] } }];
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    });
    server = https.createServer({ cert: await fs.readFile(cert), key: await fs.readFile(path.join(desktopDir(), 'localhost-key.pem')) }, (req, res) => {
      req.headers.host = new URL(desktopOrigin).host;
      return handler(req, res);
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    await fs.mkdir(config); const file = path.join(config, 'config.toml');
    await fs.writeFile(file, 'model_provider="axiom-desktop"\nmodel="gpt-unit"\ncli_auth_credentials_store="file"\n');
    await registerDesktopGateway(secret);
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replaceAll(desktopOrigin, `https://127.0.0.1:${server.address().port}`));
    await writeProviders([{ name: 'Relay', model: 'vendor-text', level: 0, mode: 'auto', baseUrl: 'https://relay.invalid/v1', apiKey: 'relay-key', codexDesktop: true,
      requestProfile: { discoveryAuth: 'bearer', openaiAuth: 'bearer', anthropicAuth: 'x-api-key', verifiedProtocols: ['openai'] } },
      { name: 'Claude', model: 'claude-opus-fixture', level: 0, mode: 'auto', baseUrl: 'https://claude.invalid/v1', apiKey: 'claude-key', codexDesktop: true }]);
    assert.equal((await desktopRoutes()).some(route => route.claude), false);
    await assert.rejects(verifyDesktopClaudeModel('Claude', undefined, async () => Response.json({}, { status: 500 })), /未加入模型目录/);
    assert.equal((await desktopRoutes()).some(route => route.claude), false);
    await verifyDesktopClaudeModel('Claude', undefined, claudeUpstream);
    assert.equal((await desktopRoutes()).some(route => route.claude), true);
    const primaryToken = jwt({ exp: Date.now() / 1000 + 3600, email: 'first@example.test',
      'https://api.openai.com/profile': { email: 'first@example.test' },
      'https://api.openai.com/auth': { chatgpt_account_id: 'primary', chatgpt_plan_type: 'plus' } });
    const primaryCredentials = JSON.stringify({ auth_mode: 'chatgpt', last_refresh: new Date().toISOString(), tokens: {
      access_token: primaryToken, id_token: primaryToken, refresh_token: 'primary-fixture-refresh', account_id: 'primary'
    } });
    await fs.writeFile(path.join(config, 'auth.json'), primaryCredentials);
    child = spawn(binary, ['app-server'], { cwd: home, stdio: ['pipe', 'pipe', 'ignore'], env: { ...env, CODEX_CA_CERTIFICATE: cert } });
    timer = setTimeout(() => child.kill('SIGKILL'), 25000);
    const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const until = async predicate => { for (;;) { const { value, done } = await lines.next(); assert.ok(!done, 'app-server closed'); const msg = JSON.parse(value); if (predicate(msg)) return msg; } };
    let seq = 0;
    const rpc = async (method, params) => { child.stdin.write(JSON.stringify({ id: ++seq, method, params }) + '\n'); const reply = await until(msg => msg.id === seq); assert.ok(!reply.error, JSON.stringify(reply.error)); return reply.result; };
    await rpc('initialize', { clientInfo: { name: 'axiom_test', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
    const list = await rpc('model/list', {});
    const secondaryAlias = list.data.find(model => model.displayName === 'second · gpt-unit')?.model;
    assert.ok(secondaryAlias, 'secondary account absent from desktop menu');
    const alias = list.data.find(model => model.displayName === 'Relay · vendor-text')?.model;
    const claudeAlias = list.data.find(model => model.displayName === 'Claude · claude-opus-fixture')?.model;
    assert.ok(alias, 'relay absent from model/list: ' + list.data.map(model => model.displayName).join(', '));
    assert.ok(claudeAlias, 'Claude absent from model/list');
    const { thread } = await rpc('thread/start', { cwd: home, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
      dynamicTools: [{ name: 'axiom_probe', description: 'Read an isolated fixture', inputSchema: { type: 'object', properties: {} } }] });
    await rpc('turn/start', { threadId: thread.id, model: 'gpt-unit', input: [{ type: 'text', text: 'quota-test' }] });
    const rejected = await until(msg => msg.method === 'turn/completed' && msg.params.threadId === thread.id);
    assert.equal(rejected.params.turn.status, 'failed');
    assert.equal(rejectedOfficialRequests, 1);
    const fixture = path.join(home, 'probe'); await fs.writeFile(fixture, 'read-only-tool-output');
    const picture = path.join(home, 'fixture.png');
    await fs.writeFile(picture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'));
    for (const model of [alias, claudeAlias, 'gpt-unit', secondaryAlias, 'gpt-unit']) {
      if (model === 'gpt-unit') officialLimit = false;
      const input = [{ type: 'text', text: 'isolated-marker' }];
      if (model === claudeAlias) input.push({ type: 'localImage', path: picture });
      await rpc('turn/start', { threadId: thread.id, model, input, ...(model === secondaryAlias ? { effort: 'high' } : {}) });
      if (model === alias || model === claudeAlias) {
        const call = await until(msg => msg.method === 'item/tool/call' || msg.method === 'turn/completed');
        assert.equal(call.params.tool, 'axiom_probe');
        child.stdin.write(JSON.stringify({ id: call.id, result: { success: true, contentItems: [{ type: 'inputText', text: (await fs.readFile(fixture, 'utf8')) + (model === claudeAlias ? '-claude' : '') }] } }) + '\n');
      }
      const done = await until(msg => msg.method === 'turn/completed' && msg.params.threadId === thread.id);
      assert.equal(done.params.turn.status, 'completed', JSON.stringify(done.params.turn.error));
    }
    assert.deepEqual(turns.map(turn => new URL(turn.url).host), ['relay.invalid', 'relay.invalid', 'chatgpt.com', 'chatgpt.com', 'chatgpt.com']);
    assert.equal(turns[3].headers.authorization, 'Bearer ' + secondaryToken);
    assert.equal(turns[3].headers['chatgpt-account-id'], 'secondary');
    assert.equal(turns[3].body.reasoning?.effort, 'high');
    assert.equal(turns[3].body.model, 'gpt-unit');
    assert.equal(turns[4].headers.authorization, 'Bearer ' + primaryToken);
    assert.equal(turns[2].headers.authorization, turns[4].headers.authorization);
    assert.equal(await fs.readFile(path.join(config, 'auth.json'), 'utf8'), primaryCredentials);
    assert.match(JSON.stringify(turns[4].body.input), /ack-3/);
    assert.equal(turns[0].headers.Authorization, 'Bearer relay-key');
    assert.equal(turns[0].body.model, 'vendor-text');
    assert.match(JSON.stringify(turns[2].body.input), /ack-1/);
    assert.match(JSON.stringify(turns[2].body.input), /read-only-tool-output/);
    assert.equal(claudeCalls.length, 4);
    const image = claudeCalls[2].messages.flatMap(message => message.content).find(part => part.type === 'image');
    assert.equal(image?.source.type, 'base64');
    assert.match(image.source.media_type, /^image\/(png|jpeg)$/);
    assert.match(JSON.stringify(claudeCalls[3].messages.at(-1)), /read-only-tool-output-claude/);
    assert.match(JSON.stringify(claudeCalls[3].messages.at(-1)), /toolu_fixture/);
  } finally {
    clearTimeout(timer);
    if (child && child.exitCode === null && child.signalCode === null) { const closed = once(child, 'close'); child.kill('SIGKILL'); await closed; }
    if (server?.listening) { const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed; }
    for (const key of ['CODEX_HOME', 'AI_GATEWAY_HOME']) { if (originalEnv[key] === undefined) delete process.env[key]; else process.env[key] = originalEnv[key]; }
    await fs.rm(home, { recursive: true, force: true });
  }
});

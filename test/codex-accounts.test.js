import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { Response } from 'undici';
import { desktopResponseOutcome } from "../dist/core/integrations/codex-desktop-responses.js";
import { desktopHandler } from '../dist/server/codex-desktop.js';
import { startLocalWebServer } from '../dist/web/local-server.js';
import { getWebDashboard } from '../dist/core/web/dashboard-service.js';
import { readUsage } from '../dist/core/config/usage-store.js';
import { newTraceId, withLogContext } from '../dist/core/logs/log-service.js';
import { listChatAccounts, loginChatAccount, readChatAccountQuota } from '../dist/core/integrations/codex-accounts.js';

test('Web isolated login, per-account catalogs, credential rotation, recorded usage and removal', { skip: process.platform === 'win32' }, async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'axiom-accounts-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  for (const [key, value] of Object.entries({ CODEX_HOME: path.join(tmp,'primary'), AI_GATEWAY_HOME: path.join(tmp,'runtime'), PATH: tmp + path.delimiter + process.env.PATH })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const jwt = data => 'unit.' + Buffer.from(JSON.stringify(data)).toString('base64url') + '.sig';
  function credential(email, account, expires) {
    return { auth_mode: 'chatgpt', tokens: { id_token: jwt({ email }), account_id: account, refresh_token: 'private-refresh',
      access_token: jwt({ exp: expires, 'https://api.openai.com/auth': { chatgpt_account_id: account }, 'https://api.openai.com/profile': { email } }) } };
  }
  const a = credential('a@example.test', 'workspace-A', 4000000000), b = credential('b@example.test', 'workspace-B', 1);
  const refreshed = credential('b@example.test', 'workspace-B', 4000000000);
  await fs.mkdir(process.env.CODEX_HOME);
  const primaryFile = path.join(process.env.CODEX_HOME, 'auth.json');
  await fs.writeFile(primaryFile, JSON.stringify(a));
  await fs.writeFile(path.join(tmp, 'codex'), `#!/usr/bin/env node
const fs=require('node:fs'),p=require('node:path');
if(process.argv.includes('--version')) process.exit(0);
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const rpc=JSON.parse(line),send=x=>console.log(JSON.stringify(x));
 if(rpc.method==='initialize') send({id:rpc.id,result:{}});
 if(rpc.method==='account/login/start'){
   const auth=process.env.HTTPS_PROXY==='http://127.0.0.1:9003' ? ${JSON.stringify(a)} : ${JSON.stringify(b)};
   fs.writeFileSync(p.join(process.env.CODEX_HOME,'auth.json'),JSON.stringify(auth));
   send({id:rpc.id,result:{authUrl:'https://auth.openai.com/example',loginId:'test'}});
   send({method:'account/login/completed',params:{loginId:'test',success:true}});
 }
 if(rpc.method==='getAuthStatus'){
   fs.writeFileSync(p.join(process.env.CODEX_HOME,'auth.json'),JSON.stringify(${JSON.stringify(refreshed)}));
   send({id:rpc.id,result:{authMethod:'chatgpt'}});
 }
 if(rpc.method==='account/rateLimits/read'){
   const auth=JSON.parse(fs.readFileSync(p.join(process.env.CODEX_HOME,'auth.json')));
   if(auth.tokens.access_token!==${JSON.stringify(refreshed.tokens.access_token)}) process.exit(1);
   const codex={limitId:'codex',primary:{usedPercent:25,windowDurationMins:300,resetsAt:2000000000},
     secondary:{usedPercent:100,windowDurationMins:10080,resetsAt:null}};
   const extra={limitName:'Extra model',secondary:{usedPercent:10}};
   const rateLimitsByLimitId=process.env.HTTPS_PROXY==='http://127.0.0.1:9001' ? {codex,extra} : null;
   const accountId=process.env.HTTPS_PROXY==='http://127.0.0.1:9002' ? 'workspace-A' : auth.tokens.account_id;
   send({id:rpc.id,result:{rateLimits:codex,rateLimitsByLimitId,accountId,ordinaryUsageAllowed:false}});
 }
});`, { mode: 0o700 });
  const web = await startLocalWebServer();
  t.after(() => web.close());
  const { origin, hash } = new URL(web.url);
  const headers = { authorization: 'Bearer ' + hash.slice(8), origin };
  const accounts = origin + '/api/codex/desktop/accounts';
  assert.equal((await fetch(accounts + '/login', { method: 'POST', headers: { ...headers, origin: 'https://invalid.example' } })).status, 403);
  const login = async () => {
    assert.equal((await fetch(accounts + '/login', { method: 'POST', headers })).status, 202);
    for(let count=0; count<100; count++){
      const result = await (await fetch(accounts,{headers})).json();
      if(result.login.status !== 'pending'){
        assert.equal(result.login.status,'done');
        assert.doesNotMatch(JSON.stringify(result), /private-refresh|access_token|id_token/);
        assert.equal(result.accounts.length,1);
        return result.accounts[0];
      }
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.fail('login timed out');
  };
  const managed = await login();
  assert.equal((await login()).id, managed.id);
  const quota = proxy => readChatAccountQuota(managed.id, proxy, new AbortController().signal);
  const primaryLimit = { limitId: 'codex', name: 'codex', windows: [
    { slot: 'primary', remainingPercent: 75, durationMinutes: 300, resetsAt: 2000000000 },
    { slot: 'secondary', remainingPercent: 0, durationMinutes: 10080, resetsAt: null },
  ] };
  assert.deepEqual(await quota('http://127.0.0.1:9001'), {
    label: managed.label,
    ordinaryUsageAllowed: false,
    limits: [primaryLimit, { limitId: 'extra', name: 'Extra model', windows: [
      { slot: 'secondary', remainingPercent: 90, durationMinutes: null, resetsAt: null },
    ] }],
  });
  assert.deepEqual((await quota('http://127.0.0.1:9000')).limits, [primaryLimit]);
  await assert.rejects(quota('http://127.0.0.1:9002'), /重新登录/);
  const reauthorize = proxy => loginChatAccount(proxy, new AbortController().signal, () => {}, managed.id);
  await assert.rejects(reauthorize('http://127.0.0.1:9003'), /与所选账号不一致/);
  await reauthorize('http://127.0.0.1:9000');
  assert.deepEqual(await listChatAccounts(), [managed]);
  assert.equal(await fs.readFile(primaryFile,'utf8'), JSON.stringify(a));
  const seen=[];
  const handler=desktopHandler('secret',async(url, opts)=>{
    const secondary=opts.headers['chatgpt-account-id']==='workspace-B';
    assert.equal(opts.headers.authorization, 'Bearer '+(secondary?refreshed:a).tokens.access_token);
    if(String(url).includes('/models'))return Response.json({models:[{slug:'same', visibility:'list'}, {slug:secondary?'B-only':'A-only'}]});
    seen.push(opts.headers['chatgpt-account-id']);
    assert.equal(JSON.parse(opts.body).model,'same');
    return Response.json({model:'same',usage:{input_tokens:5,output_tokens:2,total_tokens:7}});
  });
  const server=http.createServer((req,res)=>withLogContext({traceId:newTraceId()},()=>handler(req,res)));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>server.close());
  const request=(route,model)=>new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:server.address().port,path:'/v1/'+route,method:model?'POST':'GET',
      headers:{host:'127.0.0.1:48567','x-axiom-desktop':'secret',authorization:'Bearer '+a.tokens.access_token,'chatgpt-account-id':'workspace-A'}},res=>{
      let body='';res.on('data',s=>body+=s);res.on('end',()=>resolve([res.statusCode,JSON.parse(body)]));
    }); req.on('error',reject);req.end(model?JSON.stringify({model,input:[]}):undefined);
  });
  const [status,{models}] = await request('models');
  assert.equal(status,200);
  const aliases = models.filter(m=>m.slug.startsWith('axiom-account-'));
  assert.deepEqual(aliases.map(m=>m.display_name),['b · same','b · B-only']);
  assert.equal(models.find(m=>m.slug==='same').display_name,'a · same');
  for(const model of ['same',aliases[0].slug,'same'])assert.equal((await request('responses',model))[0],200);
  assert.deepEqual(seen,['workspace-A','workspace-B','workspace-A']);
  const label='ChatGPT（'+managed.label+'）';
  for(let i=0;i<80 && (await readUsage()).events.length<3;i++)await new Promise(r=>setTimeout(r,15));
  const events=(await readUsage()).events;
  assert.equal(events.length,3);assert.equal(events.filter(e=>e.provider===label)[0].totalTokens,7);
  assert.ok(events.filter(e=>e.provider!==label).every(e=>e.provider.includes('a@example.test')));
  const dashboard=await getWebDashboard();
  assert.ok(dashboard.calls.some(c=>c.provider===label && c.totalTokens===7 && c.state==='succeeded'));
  assert.equal((await fetch(accounts+'/'+managed.id,{method:'DELETE',headers})).status,200);
  await assert.rejects(reauthorize('http://127.0.0.1:9000'), /所选 ChatGPT 账号已不存在/);
  assert.deepEqual(await listChatAccounts(), []);
  assert.equal((await request('responses',aliases[0].slug))[0],403);
  assert.equal(seen.length,3);
  assert.equal(await fs.readFile(primaryFile,'utf8'), JSON.stringify(a));
});


test('desktop call results require terminal evidence for HTTP 200 streams', () => {
  const outcome = contents => desktopResponseOutcome(200, 'text/event-stream', contents);
  assert.equal(outcome('data: {"type":"response.created"}\n\n'), 'unknown');
  assert.equal(outcome('data: {"type":"response.failed"}\n\n'), 'failed');
  assert.equal(outcome('data: {"type":"response.completed"}\n\ndata: [DONE]\n'), 'succeeded');
});

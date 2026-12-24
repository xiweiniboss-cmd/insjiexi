import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, Response } from 'miniflare';

const origin = 'https://ins.example';
const url = 'https://www.instagram.com/reel/Dasg6uZuD5B/';

// siteverify 模拟：token 决定结果；RedFox 调用计数用于确认验证失败时不消耗上游。
function start(t, bindings) {
  const state = {redfox:0, verify:0, seen:[]};
  const mf = new Miniflare({
    modules:true, modulesRules:[{type:'ESModule',include:['**/*.js']}], scriptPath:'src/worker.js', compatibilityDate:'2026-03-01',
    d1Databases:['PARSE_DB'],
    durableObjects:{QUOTA:{className:'Quota',useSQLite:true}},
    bindings:{DAILY_SITE_LIMIT:'100',REDFOX_API_KEY:'test-only',...bindings},
    outboundService: async req=>{
      const host = new URL(req.url).hostname;
      if (host === 'redfox.hk') { state.redfox++; return Response.json({code:2000,data:{videoUrl:'https://example.cdninstagram.com/file.mp4'}}); }
      if (host === 'challenges.cloudflare.com') {
        state.verify++;
        const form = new URLSearchParams(await req.text());
        state.seen.push(form.get('response'));
        const token = form.get('response');
        if (token === 'down') return new Response('bad',{status:502});
        if (token === 'pass') return Response.json({success:true,hostname:'ins.example',action:'parse'});
        if (token === 'otherhost') return Response.json({success:true,hostname:'evil.example',action:'parse'});
        if (token === 'otheraction') return Response.json({success:true,hostname:'ins.example',action:'login'});
        return Response.json({success:false,'error-codes':['invalid-input-response']});
      }
      return new Response('test',{headers:{'content-type':'video/mp4'}});
    },
  });
  t.after(()=>mf.dispose());
  const send = (token, ip='203.0.113.1',extra={}) => mf.dispatchFetch(origin+'/api/parse',{method:'POST',
    headers:{origin,...extra,'Content-Type':'application/json','CF-Connecting-IP':ip},body:JSON.stringify(token===undefined?{url}:{url,token})});
  const status = async ip => (await mf.dispatchFetch(origin+'/api/status',{headers:{'CF-Connecting-IP':ip}})).json();
  return {state, send, status, mf};
}

const keys = {TURNSTILE_SITE_KEY:'site-test',TURNSTILE_SECRET_KEY:'secret-test'};

test('missing, invalid, wrong-host and wrong-action tokens are rejected without quota or RedFox',async t=>{
  const {state,send,status} = start(t,keys);
  const {unlimited, ...initial} = await status('203.0.113.1');
  assert.deepEqual(initial,{remaining:30,total:0,siteKey:'site-test',ready:true});
  let r = await send(undefined); assert.equal(r.status,403); assert.equal((await r.json()).error,'请先完成人机验证。');
  r = await send(''); assert.equal(r.status,403);
  r = await send('bad'); assert.equal(r.status,403); assert.equal((await r.json()).error,'验证失败，请重试。');
  r = await send('otherhost'); assert.equal(r.status,403);
  r = await send('otheraction'); assert.equal(r.status,403);
  r = await send('x'.repeat(3000)); assert.equal(r.status,403);
  assert.equal(state.redfox,0);
  assert.equal((await status('203.0.113.1')).remaining,30);
  // 验证失败不占用 60 秒间隔：紧接着的有效验证可以成功
  r = await send('pass'); assert.equal(r.status,200);
  const data = await r.json(); assert.equal(data.remaining,29);
  assert.equal(state.redfox,1);
});

test('siteverify outage returns 503 and consumes nothing',async t=>{
  const {state,send,status} = start(t,keys);
  const r = await send('down'); assert.equal(r.status,503);
  assert.equal(state.redfox,0);
  assert.equal((await status('203.0.113.1')).remaining,30);
});

test('fail closed when Turnstile keys are missing or incomplete',async t=>{
  for (const b of [{},{TURNSTILE_SITE_KEY:'site-test'},{TURNSTILE_SECRET_KEY:'secret-test'}]) {
    const {state,send,status} = start(t,b);
    const s = await status('203.0.113.2'); assert.equal(s.ready,false);
    const r = await send('pass','203.0.113.2'); assert.equal(r.status,503);
    assert.equal((await r.json()).error,'解析服务尚未配置。');
    assert.equal(state.redfox,0); assert.equal(state.verify,0);
  }
});

test('D1 ticket and SQLite Durable Object: rejected verification, manual renewal and replay', async t=>{
  const {mf,send,state} = start(t,keys);
  const db = await mf.getD1Database('PARSE_DB');
  await db.exec('CREATE TABLE media_guard(k TEXT PRIMARY KEY, exp INTEGER NOT NULL)');
  const headers = {'X-Jx-Task':'1'};
  const first = await send('pass',undefined,headers);
  const id = first.headers.get('X-Jx-Renew');
  assert.ok(id);
  const retry = token => send(token,undefined,{...headers,'X-Jx-Renew':id});
  const rejected = await retry('bad');
  assert.equal(rejected.headers.get('X-Jx-Renew-State'),'unconsumed');
  assert.equal(state.redfox,1);
  const result = await retry('pass');
  assert.equal(result.headers.get('X-Jx-Refreshed'),'1');
  assert.equal(result.headers.get('X-Jx-Renew'),null);
  const data = await result.json();
  assert.equal(data.total,1);
  assert.equal(data.remaining,29);
  assert.equal((await retry('pass')).status,409);
  assert.equal(state.redfox,2);
});

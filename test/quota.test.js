import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

// 用原 Worker 入口和 SQLite，控制 DO 回写时序，无需等待真实的 60 秒。
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== 'cloudflare:workers') return next(name, context);
    return {shortCircuit:true, url:'data:text/javascript,export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} }'};
  }
});
const {default:worker, Quota} = await import('../src/worker.js');
hooks.deregister();

function setup(t, time='12:00:00') {
  let now = Date.parse('2026-12-01T'+time+'+08:00');
  t.mock.method(Date, 'now', () => now);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = {
    sql:{exec(query,...args) {
      const rows = db.prepare(query).all(...args);
      return {toArray:()=>rows, one:()=>rows[0]};
    }},
    transactionSync(fn) {
      db.exec('BEGIN');
      try {
        const value = fn();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async setAlarm() {}
  };
  const env = {DAILY_SITE_LIMIT:'100', REDFOX_API_KEY:'mock', TURNSTILE_SITE_KEY:'mock',
    TURNSTILE_SECRET_KEY:'mock', QUOTA:{getByName:()=>quota}};
  const quota = new Quota({storage},env);
  const state = {calls:0, response:'ok'};
  t.mock.method(globalThis,'fetch',async url=>{
    if (url==='https://challenges.cloudflare.com/turnstile/v0/siteverify')
      return Response.json({success:true,hostname:'ins.example',action:'parse'});
    assert.equal(url,'https://redfox.hk/story/api/ins/postDetail');
    state.calls++;
    if (state.response==='timeout') throw new DOMException('timeout','TimeoutError');
    return Response.json({code:2000,data:state.response==='empty'?{}:{videoUrl:'https://cdninstagram.com/video.mp4'}});
  });
  const origin='https://ins.example';
  const send=()=>worker.fetch(new Request(origin+'/api/parse',{
    method:'POST',headers:{origin,'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.1'},
    body:JSON.stringify({url:'https://www.instagram.com/p/Abcde/',token:'pass'})
  }),env);
  const advance=ms=>{now+=ms};
  async function fill29() {
    for (let i=1;i<=29;i++) {
      const res=await send();
      assert.equal(res.status,200);
      assert.equal((await res.json()).remaining,30-i);
      advance(60000);
    }
  }
  return {db,quota,storage,state,send,advance,fill29};
}

for (const stage of ['reserve','success']) {
  test('last slot stays reserved across cooldown with delayed '+stage, async t=>{
    const {quota,state,send,advance,fill29}=setup(t);
    await fill29();
    const entered=Promise.withResolvers(), resume=Promise.withResolvers();
    const original=quota[stage].bind(quota);
    t.mock.method(quota,stage,async (...args)=>{
      const slot=stage==='reserve' ? original(...args) : null;
      entered.resolve();
      await resume.promise;
      return slot ?? original(...args);
    },{times:1});
    const pending=send();
    await entered.promise;
    advance(59999);
    assert.equal((await send()).status,429);
    advance(1);
    const other=await send();
    resume.resolve();
    const first=await pending;
    assert.equal(other.status,429);
    assert.equal(state.calls,30);
    assert.equal(first.status,200);
    const result=await first.json();
    assert.deepEqual([result.remaining,result.total],[0,30]);
    advance(60000);
    assert.equal((await send()).status,429);
  });
}

test('known failures release only the user slot and preserve cooldown and site attempts',async t=>{
  const {db,state,send,advance,fill29}=setup(t);
  await fill29();
  for (const [response,http] of [['empty',422],['timeout',502]]) {
    state.response=response;
    assert.equal((await send()).status,http);
    assert.equal(db.prepare('SELECT count(*) n FROM holds').get().n,0);
    advance(59999);
    assert.equal((await send()).status,429);
    advance(1);
  }
  state.response='ok';
  const results=await Promise.all(Array.from({length:8},send));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,429,429,429,429,429,429,429]);
  assert.equal((await results.find(r=>r.ok).json()).remaining,0);
  assert.equal(state.calls,32);
  assert.equal(db.prepare("SELECT n FROM counters WHERE id='site'").get().n,32);
});

test('release and settlement are scoped to one owner and token, even after restart',async t=>{
  const {db,storage,quota,advance}=setup(t);
  const a=quota.reserve('alice');
  advance(60000);
  const b=quota.reserve('alice');
  const restarted=new Quota({storage},{DAILY_SITE_LIMIT:'100'});
  restarted.release('bob',b.token);
  restarted.release('alice',a.token);
  restarted.release('alice',a.token);
  assert.equal(restarted.status('alice').remaining,29);
  await assert.rejects(restarted.success('alice',a.token,[]),/reservation/);
  await assert.rejects(restarted.success('bob',b.token,[]),/reservation/);
  await restarted.success('alice',b.token,[{url:'media'}]);
  await assert.rejects(restarted.success('alice',b.token,[{url:'duplicate'}]),/reservation/);
  assert.deepEqual(restarted.status('alice'),{remaining:29,total:1});
  assert.equal(db.prepare('SELECT count(*) n FROM files').get().n,1);
});

test('midnight keeps cooldown but old settlement never spends new day quota',async t=>{
  const {quota,advance}=setup(t,'23:59:50');
  const yesterday=quota.reserve('alice');
  advance(59999);
  assert.match(quota.reserve('alice').error,/1 秒/);
  assert.equal(quota.status('alice').remaining,30);
  advance(1);
  const today=quota.reserve('alice');
  await quota.success('alice',yesterday.token,[]);
  assert.deepEqual(quota.status('alice'),{remaining:29,total:1});
  await quota.success('alice',today.token,[]);
  assert.deepEqual(quota.status('alice'),{remaining:29,total:2});
});

test('old counters survive upgrade and expired holds cannot settle',async t=>{
  const {db,storage,advance}=setup(t);
  db.exec('DROP TABLE holds');
  const day=Math.floor((Date.now()+8*3600000)/86400000);
  db.prepare("INSERT INTO counters VALUES('alice',?,29,0),('total',0,50,0)").run(day);
  const upgraded=new Quota({storage},{DAILY_SITE_LIMIT:'100'});
  const last=upgraded.reserve('alice');
  advance(60000);
  assert.ok(upgraded.reserve('alice').error);
  await upgraded.success('alice',last.token,[]);
  assert.deepEqual(upgraded.status('alice'),{remaining:0,total:51});
  const lost=upgraded.reserve('bob');
  advance(2*86400000);
  upgraded.reserve('alice');
  await assert.rejects(upgraded.success('bob',lost.token,[]),/reservation/);
  assert.equal(db.prepare('SELECT count(*) n FROM holds').get().n,1);
  assert.deepEqual(upgraded.status('bob'),{remaining:30,total:51});
});

test('settlement rolls back as a unit and uncertain RPC never releases the slot',async t=>{
  const {db,send,quota}=setup(t);
  db.exec("CREATE TRIGGER fail_file BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT,'disk error'); END");
  assert.equal((await send()).status,502);
  const {ip,token}=db.prepare('SELECT * FROM holds').get();
  assert.deepEqual(quota.status(ip),{remaining:29,total:0});
  db.exec('DROP TRIGGER fail_file');
  await quota.success(ip,token,[{url:'media'}]);
  assert.deepEqual(quota.status(ip),{remaining:29,total:1});
});

test('lost response after commit does not refund or duplicate a successful attempt',async t=>{
  const {quota,send}=setup(t);
  const settle=quota.success.bind(quota);
  let args;
  t.mock.method(quota,'success',async (...input)=>{
    args=input;
    await settle(...input);
    throw new Error('response lost');
  });
  assert.equal((await send()).status,502);
  await assert.rejects(settle(...args),/reservation/);
  assert.deepEqual(quota.status(args[0]),{remaining:29,total:1});
});

test('concurrent failures from different clients still consume the site cap',async t=>{
  const {quota}=setup(t);
  const slots=await Promise.all(Array.from({length:110},async (_,i)=>{
    const slot=quota.reserve('client'+i);
    if (slot.token) quota.release('client'+i,slot.token);
    return slot;
  }));
  assert.equal(slots.filter(s=>s.token).length,100);
  assert.equal(slots.filter(s=>s.error).length,10);
  assert.deepEqual(quota.status('client0'),{remaining:30,total:0});
});

test('late failure frees the last slot immediately once cooldown has elapsed',async t=>{
  const {quota,state,send,advance,fill29}=setup(t);
  await fill29();
  const entered=Promise.withResolvers(), resume=Promise.withResolvers();
  const reserve=quota.reserve.bind(quota);
  t.mock.method(quota,'reserve',async ip=>{
    const slot=reserve(ip);
    entered.resolve();
    await resume.promise;
    return slot;
  },{times:1});
  state.response='empty';
  const first=send();
  await entered.promise;
  advance(61000);
  assert.equal((await send()).status,429);
  assert.equal(state.calls,29);
  resume.resolve();
  assert.equal((await first).status,422);
  state.response='ok';
  const result=await send();
  assert.equal(result.status,200);
  assert.equal((await result.json()).remaining,0);
  assert.equal(state.calls,31);
});

test('Christmas waives the personal limit, retaining cooldown and expiry', t => {
  const {quota,advance} = setup(t);
  advance(31*86400000);
  for (let i=0;i<35;i++) {
    assert.ok(quota.reserve('alice').token);
    assert.match(quota.reserve('alice').error, /秒/);
    advance(60000);
  }
  assert.equal(quota.status('alice').unlimited, true);
  advance(86400000);
  assert.deepEqual(quota.status('alice'), {remaining:30,total:0});
});

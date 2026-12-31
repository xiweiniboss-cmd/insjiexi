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
    alarmTime:null,
    async getAlarm(){ return this.alarmTime; },
    async setAlarm(time){ this.alarmTime = time; }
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
  return {db,env,quota,storage,state,send,advance,fill29};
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
  db.exec("CREATE TRIGGER fail_total BEFORE INSERT ON counters WHEN NEW.id='total' BEGIN SELECT RAISE(ABORT,'disk error'); END");
  assert.equal((await send()).status,502);
  const {ip,token}=db.prepare('SELECT * FROM holds').get();
  assert.deepEqual(quota.status(ip),{remaining:29,total:0});
  db.exec('DROP TRIGGER fail_total');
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

test('indexed cleanup keeps the earliest alarm and reschedules only remaining files', async t => {
  const {db,quota,storage,advance}=setup(t);
  for (const [table,index] of [['files','files_expires'],['counters','counters_day']]) {
    assert.ok(db.prepare('PRAGMA index_list('+table+')').all().some(row=>row.name===index));
  }
  const add = async name => quota.success(name,quota.reserve(name).token,[{url:name}]);
  const first = await add('a');
  const alarm = storage.alarmTime;
  assert.equal(alarm,Date.now()+1800000);
  advance(60000);
  const second = await add('b');
  assert.equal(storage.alarmTime,alarm);
  advance(1740000);
  await quota.alarm();
  assert.equal(quota.lookup(first.items[0].id),null);
  assert.equal(quota.lookup(second.items[0].id),'b');
  assert.equal(storage.alarmTime,alarm+60000);
});

for (const status of [409,429]) {
  test('local rejection '+status+' does not charge site or user quota', async t => {
    const {db,env,state,send}=setup(t);
    env.PARSE_DB = {prepare(sql) {
      return {
        bind(){return this;},
        async first(){return sql.includes('SELECT exp') && status === 429 ? {exp:Date.now()+60000} : null;},
        async run(){}, async all(){return {results:[]};},
      };
    }};
    const res = await send();
    assert.equal(res.status,status);
    assert.equal(state.calls,0);
    assert.equal(db.prepare("SELECT n FROM counters WHERE id='site'").get().n,0);
    assert.equal(db.prepare('SELECT count(*) n FROM holds').get().n,0);
  });
}

test('refund requires owner and token, is idempotent and never crosses the Beijing day', t => {
  const {db,quota,advance}=setup(t,'23:59:00');
  const site = ()=>db.prepare("SELECT n FROM counters WHERE id='site'").get().n;
  const a=quota.reserve('a'), b=quota.reserve('b');
  quota.release('a',b.token,true);
  assert.equal(site(),2);
  quota.release('a',a.token,true);
  quota.release('a',a.token,true);
  assert.equal(site(),1);
  advance(60000);
  quota.reserve('c');
  quota.release('b',b.token,true);
  assert.equal(site(),1);
});

test('missing trusted IP refuses admission and status without a local fallback', async t => {
  const {env,state}=setup(t);
  for (const path of ['parse','status']) {
    const res=await worker.fetch(new Request('https://ins.example/api/'+path,{method:path==='parse'?'POST':'GET'}),env);
    assert.equal(res.status,503);
  }
  assert.equal(state.calls,0);
});

test('signed media URLs bypass the global DO, reject tampering, cross-origin use and expiry', async t => {
  const {db,env,send,advance}=setup(t);
  const {items}=await (await send()).json();
  const id=items[0].id;
  assert.equal(db.prepare('SELECT count(*) n FROM files').get().n,0);
  let calls=0;
  t.mock.method(env.QUOTA,'getByName',()=>{throw new Error('unexpected lookup');});
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(url,'https://cdninstagram.com/video.mp4');
    assert.equal(init.redirect,'manual');
    assert.ok(init.signal instanceof AbortSignal);
    calls++;
    return new Response('a',{status:206,headers:{'Content-Type':'video/mp4','Content-Range':'bytes 0-0/1'}});
  });
  const file=(value,host='ins.example')=>worker.fetch(new Request('https://'+host+'/api/file/'+value,
    {headers:{Range:'bytes=0-0','CF-Connecting-IP':'192.0.2.1'}}),env);
  assert.equal((await file(id)).status,206);
  assert.equal((await file(id,'other.example')).status,410);
  assert.equal((await file(id.slice(0,-1)+(id.endsWith('A')?'B':'A'))).status,410);
  advance(1800000);
  assert.equal((await file(id)).status,410);
  assert.equal(calls,1);
});

test('post detail metrics use the detail route and the original response body once', async t => {
  const {env,send}=setup(t);
  const samples=[];
  env.PARSE_DB={prepare(sql){
    return { bind(...args){this.args=args;return this;}, async first(){return {k:this.args[0]};},
      async run(){if(sql.includes('media_window')) samples.push(this.args);}, async all(){return {results:[]};}};
  }};
  const res=await send();
  assert.equal(res.status,200);
  assert.ok(samples.some(row=>row[1]==='ins' && row[2]==='rf_detail' && row[3]===1));
  assert.ok(!samples.some(row=>row[2]==='rf_media'));
});

test('blocklist covers the whole IPv6 /64 before verification and opt-in logging only records clean links', async t => {
  const {env,state,send}=setup(t);
  const calls=[];
  env.PARSE_DB={prepare(sql) {
    return {
      bind(...args){this.args=args;return this;},
      async first(){
        if (sql.includes('FROM blocklist')) return this.args.includes('2001:db8:0:0::/64') ? {hit:1} : null;
        return {k:this.args[0]};
      },
      async run(){ if (sql.includes('INTO parse_log')) calls.push(this.args); },
    };
  }};
  const origin='https://ins.example';
  const attempt = ip => worker.fetch(new Request(origin+'/api/parse',{
    method:'POST',headers:{origin,'Content-Type':'application/json','CF-Connecting-IP':ip},
    body:JSON.stringify({url:'https://instagram.com/p/Abcde/?igsh=hidden',token:'test-only'})
  }),env);
  assert.equal((await attempt('2001:db8::9')).status,403);
  assert.equal(state.calls,0);
  assert.equal((await send()).status,200);
  assert.equal(calls.length,0);
  env.INS_PARSE_LOG='1';
  assert.equal((await attempt('192.0.2.2')).status,200);
  assert.equal(calls.length,1);
  assert.equal(calls[0][1],'https://www.instagram.com/p/Abcde/');
  assert.equal(calls[0][2],1);
  assert.ok(!JSON.stringify(calls).includes('hidden'));
  env.PARSE_LOG_OFF='1';
  assert.equal((await attempt('192.0.2.3')).status,200);
  assert.equal(calls.length,1);
});

test('a validated refresh works at the personal limit but still costs a site attempt', async t => {
  const {quota,db}=setup(t);
  const d=Math.floor((Date.now()+8*3600000)/86400000);
  db.prepare("INSERT INTO counters VALUES('alice',?,30,?)").run(d,Date.now());
  assert.ok(quota.reserve('alice').error);
  const refresh=quota.reserve('alice',true);
  assert.ok(refresh.token);
  await quota.success('alice',refresh.token,[],true);
  assert.deepEqual(quota.status('alice'),{remaining:0,total:0});
  assert.equal(quota.count('site',d).n,1);
});

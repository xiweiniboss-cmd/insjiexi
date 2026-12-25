import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';

const status = (remaining, total) => Response.json({ready:true, siteKey:'mock', remaining, total});
const success = headers => Response.json({
  remaining:0, total:101, title:'示例',
  items:[{id:'example', type:'image', url:'https://cdninstagram.com/example.jpg'}]
}, {headers});

let instance = 0;
async function page(t, time = '12:00:00') {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:Date.parse('2026-12-01T'+time+'+08:00')});
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('timeout','TimeoutError')), ms);
    return controller.signal;
  });
  const element = () => ({
    addEventListener(name, fn) { this["on" + name] = fn; },
    children:[], style:{}, textContent:'', classList:{toggle(){}}, setAttribute(){}, removeAttribute(){},
    replaceChildren(...children) { this.children = children; }, click() { this.clicked = true; }
  });
  const nodes = {}, get = id => nodes[id] ??= element();
  const widgets = [], requests = [], replies = [];
  let note, visibility;
  get('parseCount').parentElement = {append(el) { note = el; }};
  get('urlInput').value = 'https://instagram.com/p/Abcde/';
  const globals = {
    document:{hidden:false, getElementById:get, querySelector:get, createElement:element,
      addEventListener(name, fn) { if (name === 'visibilitychange') visibility = fn; }},
    window:{turnstile:{render(el, options) { return widgets.push(options); }, remove(){}}},
    ResizeObserver:class { observe(){} }, location:{hash:''}, matchMedia:()=>({matches:false})
  };
  for (const [key,value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => original ? Object.defineProperty(globalThis,key,original) : delete globalThis[key]);
    globalThis[key] = value;
  }
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push((opts.method || 'GET')+' '+url);
    const reply = replies.shift();
    if (reply === 'timeout') return new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
    });
    if (reply instanceof Error) throw reply;
    if (!reply) throw new Error('Unexpected request '+url);
    return reply;
  });
  replies.push(status(1,100));
  await import('../public/app.js?test='+ ++instance);
  await flush();
  async function verify(response) {
    if (response) replies.push(response);
    get('parseBtn').onclick();
    await flush();
  }
  return {
    get, widgets, requests, replies, verify,
    note:()=>note.textContent,
    counts:()=>[String(get('quotaCount').textContent),get('parseCount').textContent],
    async submit(...responses) {
      await verify();
      replies.push(...responses);
      widgets.at(-1).callback('token');
      await flush();
    },
    async tick(ms) { t.mock.timers.tick(ms); await flush(); },
    visible() { document.hidden = false; visibility(); }
  };
}

const parseRequests = ['GET /api/status','POST /api/parse'];
const refreshed = [...parseRequests,'GET /api/status'];

for (const [code, uncertain] of [[502,true],[504,true],[422,false],[429,false]]) {
  test('JSON HTTP '+code+' preserves the error and refreshes quota once', async t => {
    const p = await page(t);
    const error = '原始错误 '+code;
    await p.submit(Response.json({error},{status:code}),status(0,100));
    assert.deepEqual(p.counts(),['0','100']);
    assert.equal(p.get('errorMsg').textContent,error);
    if (uncertain) assert.match(p.note(),/结算.*未确认/);
    else assert.equal(p.note(),'');
    await p.tick(120000);
    assert.deepEqual(p.requests,refreshed);
    assert.equal(p.widgets.length,1);
  });
}

for (const outcome of ['release','success']) {
  test('timeout snapshot does not confirm delayed '+outcome, async t => {
    const p = await page(t);
    await p.submit('timeout', status(0,100));
    await p.tick(40000);
    assert.deepEqual(p.counts(),['0','100']);
    assert.match(p.get('errorMsg').textContent,/超时/);
    assert.equal(p.get('parseBtn').disabled,false);
    await p.tick(120000);
    assert.deepEqual(p.requests,refreshed);
    assert.match(p.note(),/结算.*未确认/);
    // A later lookup can show the new balance but cannot identify the original settlement.
    await p.verify(outcome === 'release' ? status(1,100) : status(0,101));
    assert.deepEqual(p.counts(),outcome === 'release' ? ['1','100'] : ['0','101']);
    assert.match(p.note(),/结算.*未确认/);
  });
}

test('a lost response and a failed refresh keep separate warnings', async t => {
  const p = await page(t);
  await p.submit(new TypeError('offline'),status(0,null));
  assert.deepEqual(p.requests,refreshed);
  assert.deepEqual(p.counts(),['1','100']);
  assert.match(p.get('errorMsg').textContent,/网络异常/);
  assert.match(p.note(),/未同步/);
  assert.match(p.note(),/结算.*未确认/);
  await p.verify(status(0,101));
  assert.deepEqual(p.counts(),['0','101']);
  assert.doesNotMatch(p.note(),/未同步/);
  assert.match(p.note(),/结算.*未确认/);
});

for (const order of ['AB','BA']) {
  test('cancelled verification still delivers latest quota in order '+order, async t => {
    const p = await page(t);
    const a = Promise.withResolvers(), b = Promise.withResolvers();
    await p.submit(Response.json({error:'失败'},{status:502}),a.promise);
    await p.verify(b.promise);
    p.get('urlInput').oninput();
    for (const key of order) {
      if (key === 'A') a.resolve(status(0,100));
      else b.resolve(status(0,101));
      await flush();
    }
    assert.deepEqual(p.counts(),['0','101']);
    assert.equal(p.widgets.length,1);
    await p.verify(status(0,101));
    const widget = p.widgets.at(-1);
    widget.callback('queued');
    p.get('urlInput').oninput();
    widget.callback('late');
    await flush();
    assert.deepEqual(p.requests,[...refreshed,'GET /api/status','GET /api/status']);
  });
}

for (const date of [undefined,'invalid','Tue, 01 Dec 2026 15:59:59 GMT','Tue, 01 Dec 2026 16:00:01 GMT']) {
  test('cross-day preview and download survive Date '+date, async t => {
    const p = await page(t,'23:59:59');
    const parse = Promise.withResolvers(), lookup = Promise.withResolvers();
    await p.submit(parse.promise,lookup.promise);
    await p.tick(1000);
    parse.resolve(success(date ? {Date:date} : {}));
    await flush();
    assert.deepEqual(p.counts(),['1','100']);
    assert.deepEqual(p.requests,refreshed);
    const media = p.get('.jx-still').children[0];
    assert.equal(media.src,'/api/file/example');
    lookup.resolve(status(30,101));
    await flush();
    assert.deepEqual(p.counts(),['30','101']);
    assert.equal(p.get('.jx-still').children[0],media);
    assert.equal(p.get('result').hidden,false);
    p.replies.push(new Response('image',{headers:{'Content-Type':'image/jpeg'}}));
    await p.get('dlBtn').onclick();
    assert.equal(p.get('manualDownload').clicked,true);
    assert.deepEqual(p.requests,[...refreshed,'GET /api/file/example?save']);
  });
}

test('failed new-day lookup is not a trusted snapshot, visibility retries are bounded', async t => {
  const p = await page(t,'23:59:59');
  document.hidden = true;
  await p.tick(1000);
  const lookup = Promise.withResolvers();
  await p.verify(lookup.promise);
  p.get('urlInput').oninput();
  lookup.resolve(status(-1,100));
  await flush();
  assert.match(p.note(),/未同步/);
  assert.deepEqual(p.counts(),['1','100']);
  for (let i=0;i<100;i++) p.visible();
  assert.equal(p.requests.length,2);
  await p.tick(60000);
  p.replies.push(status(30,100));
  for (let i=0;i<100;i++) p.visible();
  await flush();
  assert.deepEqual(p.counts(),['30','100']);
  assert.equal(p.note(),'');
  assert.deepEqual(p.requests,Array(3).fill('GET /api/status'));
  assert.equal(p.widgets.length,0);
});

test('same-day success uses its own valid counts with no extra lookup', async t => {
  const p = await page(t);
  await p.submit(success());
  assert.deepEqual(p.counts(),['0','101']);
  assert.equal(p.note(),'');
  assert.deepEqual(p.requests,parseRequests);
});

test('warming verification never renders a widget or submits a link', async t => {
  const p = await page(t);
  p.get('urlInput').onfocus();
  p.get('pasteBtn').onpointerdown();
  await flush();
  assert.deepEqual(p.requests,['GET /api/status']);
  assert.equal(p.widgets.length,0);
});

test('stale verification configuration is refreshed before rendering', async t => {
  const p = await page(t);
  await p.tick(300001);
  await p.verify(Response.json({siteKey:'rotated',ready:true,total:101,remaining:1}));
  assert.equal(p.widgets[0].sitekey,'rotated');
  assert.deepEqual(p.requests,['GET /api/status','GET /api/status']);
});

test('fresh configuration is reused through cancellation without another status request', async t => {
  const p = await page(t);
  await p.verify();
  p.get('urlInput').oninput();
  await p.verify();
  assert.equal(p.widgets.length,2);
  assert.deepEqual(p.requests,['GET /api/status']);
});

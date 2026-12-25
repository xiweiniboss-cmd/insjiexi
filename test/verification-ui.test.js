import test from 'node:test';
import assert from 'node:assert/strict';
import { verificationBox, fetchStatus } from '../public/verification.js';

function setup(t) {
  const renders = [], removed = [];
  let state, resize;
  const container = {clientWidth:324, classList:{toggle(){}}, replaceChildren(){}};
  const api = {
    render(el, opts) { assert.equal(el,container); renders.push(opts); return renders.length; },
    remove(id) { removed.push(id); }
  };
  const original = {window:globalThis.window, ResizeObserver:globalThis.ResizeObserver, fetch:globalThis.fetch};
  t.after(() => Object.assign(globalThis, original));
  globalThis.window = {turnstile:api};
  globalThis.ResizeObserver = class { observe() {} constructor(fn){resize=fn;} };
  globalThis.fetch = async () => Response.json({ready:true, siteKey:'test'});
  const box = verificationBox(container,fetchStatus,s=>{state=s;});
  return {box,renders,removed,state:()=>state,resize(width){container.clientWidth=width;resize();}};
}

test('Chinese widget follows container width and ignores stale verification callbacks',async t=>{
  const {box,renders,removed,state,resize} = setup(t);
  await box.start();
  assert.equal(renders[0].action,'parse');
  assert.equal(renders[0].language,'zh-cn');
  assert.equal(renders[0].size,'flexible');
  assert.equal(state().token,'');
  renders[0].callback('valid');
  await Promise.resolve();
  assert.equal(state().token,'valid');
  resize(300);
  assert.equal(renders.length,1);
  resize(254);
  assert.deepEqual(removed,[1]);
  assert.equal(renders[1].size,'compact');
  renders[0].callback('stale');
  await Promise.resolve();
  assert.equal(state().token,'');
  renders[1].callback('second');
  box.cancel();
  await box.start();
  assert.equal(state().token,'');
  renders[2]['error-callback']();
  assert.ok(state().message);
});

test('errors, expiry and timeout clear tokens and allow retry',async t=>{
  const {box,renders,state} = setup(t);
  for (const event of ['expired-callback','timeout-callback','unsupported-callback','error-callback']) {
    await box.start();
    const widget = renders.at(-1);
    widget.callback('ok');
    await Promise.resolve();
    widget[event]();
    assert.equal(state().token,'');
    assert.ok(state().message);
  }
  await box.start();
  renders.at(-1).callback('fresh');
  await Promise.resolve();
  assert.equal(state().token,'fresh');
  assert.equal(state().message,'');
});

test('unconfigured and unreachable status never enable submission',async t=>{
  const {box,state,renders} = setup(t);
  globalThis.fetch = async () => Response.json({ready:false});
  await box.start();
  assert.equal(state().token,'');
  assert.match(state().message,/配置/);
  globalThis.fetch = async () => {throw new Error('offline');};
  await box.start();
  assert.equal(state().token,'');
  assert.ok(state().message);
  assert.equal(renders.length,0);
});

test('no widget before start and no delayed submission after cancel',async t=>{
  const {box,renders,state} = setup(t);
  await Promise.resolve();
  assert.equal(renders.length,0);
  assert.equal(state(),undefined);
  const loading = box.start();
  box.cancel();
  await loading;
  assert.equal(renders.length,0);
  await box.start();
  renders[0].callback('late');
  box.cancel();
  await Promise.resolve();
  assert.equal(state().token,'');
});

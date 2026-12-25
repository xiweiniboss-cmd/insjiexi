import test from 'node:test';
import assert from 'node:assert/strict';
import { localHistory } from '../public/history.js';

test('history is disabled initially, stores ten confirmed permalinks, restores without submission and clears on opt-out', t => {
  const saved = new Map(), elements = new Map(), restored = [];
  const create = () => ({
    children:[], replaceChildren(){ this.children=[]; }, append(element){ this.children.push(element); },
  });
  const byId = id => {
    if (!elements.has(id)) elements.set(id,create());
    return elements.get(id);
  };
  const globals = {
    document:{getElementById:byId,createElement:create},
    localStorage:{getItem:key=>saved.get(key),setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)},
  };
  for (const [name,value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,value});
    t.after(()=>descriptor ? Object.defineProperty(globalThis,name,descriptor) : delete globalThis[name]);
  }
  const history = localHistory(url=>restored.push(url));
  const link = n => 'https://www.instagram.com/p/Abcde'+n+'/';
  history.remember(link(1));
  assert.equal(saved.size,0);
  const opt = byId('rememberLinks');
  opt.checked = true;
  opt.onchange();
  for (let i=0; i<12; i++) history.remember(link(i)+'?igsh=tracking');
  history.remember(link(4));
  history.remember('https://cdninstagram.com/secret?file=private');
  const list = JSON.parse(saved.get('ins-links-v1'));
  assert.equal(list.length,10);
  assert.equal(list[0],link(4));
  assert.ok(list.every(url=>!url.includes('?')));
  byId('localHistory').children[0].children[0].onclick();
  assert.deepEqual(restored,[link(4)]);
  byId('clearHistory').onclick();
  assert.equal(saved.get('ins-links-v1'),'[]');
  opt.checked=false;
  opt.onchange();
  assert.equal(saved.size,0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareFile} from '../public/download.js';

const mp4 = new Uint8Array(4096);
mp4.set(Buffer.from('ftypisom'),4);
const video = (data = mp4, headers = {}, status = 200) => new Response(data, {status,headers:{
  'Content-Type':'video/mp4','Content-Length':String(data.length), ...headers
}});
const prepare = (progress=()=>{}) => prepareFile('/api/file/test',true,new AbortController().signal,progress);

test('build a named, byte-identical file for mobile sharing',async t=>{
  t.mock.method(globalThis,'fetch',async()=>video());
  const progress = [];
  const {file} = await prepare((received,total)=>progress.push([received,total]));
  assert.equal(file.type,'video/mp4');
  assert.match(file.name,/\.mp4$/);
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()),mp4);
  assert.deepEqual(progress.at(-1),[4096,4096]);
});

test('use range metadata when full response omits Content-Length',async t=>{
  t.mock.method(globalThis,'fetch',async (href,opts)=>{
    if(opts.headers?.Range === 'bytes=0-0') return video(mp4.slice(0,1),{'Content-Range':'bytes 0-0/4096'},206);
    return new Response(mp4,{headers:{'Content-Type':'video/mp4'}});
  });
  assert.equal((await prepare()).file.size,4096);
});

test('large files use same-origin native downloads',async t=>{
  t.mock.method(globalThis,'fetch',async ()=>video(mp4,{'Content-Length':String(100*1024*1024+1)}));
  const result = await prepare();
  assert.equal(result.href,'/api/file/test?save');
  assert.equal(result.file,undefined);
});

test('unknown size streams actual bytes for the save sheet',async t=>{
  t.mock.method(globalThis,'fetch',async ()=>new Response(mp4,{headers:{'Content-Type':'video/mp4'}}));
  const updates = [];
  const result = await prepare((n,total)=>updates.push([n,total]));
  assert.deepEqual(updates.at(-1),[4096,0]);
  assert.equal(result.total,4096);
  assert.deepEqual(new Uint8Array(await result.file.arrayBuffer()),mp4);
});

test('stop an unknown length stream when it exceeds the buffer limit',async t=>{
  const chunk = new Uint8Array(1024*1024);
  let cancelled = false;
  t.mock.method(globalThis,'fetch',async (_,init)=>init.headers?.Range ?
    new Response(null,{status:416}) : new Response(new ReadableStream({
      pull(c){ c.enqueue(chunk); }, cancel(){ cancelled=true; }
    }), {headers:{'Content-Type':'video/mp4'}}));
  const result = await prepare();
  assert.equal(result.href,'/api/file/test?save');
  assert.equal(result.file,undefined);
  assert.ok(cancelled);
});

test('never save expired links, web pages, empty, partial or truncated video',async t=>{
  let response;
  t.mock.method(globalThis,'fetch',async()=>response);
  for (response of [new Response('expired',{status:410}), new Response('<html>'),
    video(new Uint8Array()),video(mp4,{'Content-Length':'5000'}),video(mp4,{},206),
    video('<html>'.repeat(500)),video(mp4,{'Content-Range':'bytes 0-4095/8192'})]) {
    await assert.rejects(prepare(),/expired|invalid|incomplete/);
  }
});

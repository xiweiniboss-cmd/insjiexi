import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, Response } from 'miniflare';

const origin = 'https://ins.example';
test('Worker with SQLite quota, mocked RedFox and streaming download',async t=>{
  let calls = 0;
  const mf = new Miniflare({
    modules:true, modulesRules:[{type:'ESModule',include:['**/*.js']}], scriptPath:'src/worker.js', compatibilityDate:'2026-03-01',
    durableObjects:{QUOTA:{className:'Quota',useSQLite:true}},
    bindings:{DAILY_SITE_LIMIT:'100',REDFOX_API_KEY:'test-only',TURNSTILE_SITE_KEY:'site-test',TURNSTILE_SECRET_KEY:'secret-test'},
    outboundService: async req=>{
      if (new URL(req.url).hostname === 'challenges.cloudflare.com') return Response.json({success:true,hostname:'ins.example',action:'parse'});
      if (new URL(req.url).hostname === 'redfox.hk') {
        calls++;
        return Response.json({code:2000,data:{videoUrl:'https://example.cdninstagram.com/file.mp4'}});
      }
      if (req.headers.get('range') === 'bytes=1-2') {
        return new Response('te',{status:206,headers:{'content-type':'video/mp4','content-range':'bytes 0-1/4'}});
      }
      if (req.headers.get('range') === 'bytes=4-') return new Response('end',{status:416,headers:{'content-range':'bytes */4'}});
      if (req.headers.get('range')) {
        assert.equal(req.headers.get('if-range'),'"version"');
        return new Response('st',{status:206,headers:{'content-type':'video/mp4','content-range':'bytes 2-3/4',ETag:'"version"'}});
      }
      return new Response('test',{headers:{'content-type':'video/mp4'}});
    },
  });
  t.after(()=>mf.dispose());
  const url='https://www.instagram.com/reel/Dasg6uZuD5B/';
  const send=(value,from=origin)=>mf.dispatchFetch(origin+'/api/parse',{method:'POST',
    headers:{origin:from,'CF-Connecting-IP':'192.0.2.2','Content-Type':'application/json'},body:JSON.stringify({url:value,token:'pass'})});
  assert.equal((await send(url,'https://elsewhere.example')).status,403);
  assert.equal((await send('invalid')).status,400);
  const results=await Promise.all([send(url),send(url)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,429]);
  assert.equal(calls,1);
  const data=await results.find(r=>r.ok).json();
  assert.equal(data.total,1);
  assert.equal(data.remaining,29);
  const file=origin+'/api/file/'+data.items[0].id;
  const dl=await mf.dispatchFetch(file+'?save');
  assert.match(dl.headers.get('content-disposition'),/attachment.*mp4/);
  assert.equal(await dl.text(),'test');
  const partial=await mf.dispatchFetch(file,{headers:{range:'bytes=2-3','If-Range':'"version"'}});
  assert.equal(partial.status,206);
  assert.equal(await partial.text(),'st');
  assert.equal(partial.headers.get('etag'),'"version"');
  const mismatch = await mf.dispatchFetch(file,{headers:{range:'bytes=1-2'}});
  assert.equal(mismatch.status,502);
  assert.equal(mismatch.headers.has('content-range'),false);
  const invalid=await mf.dispatchFetch(file,{headers:{range:'bytes=4-'}});
  assert.equal(invalid.status,416);
  assert.equal(invalid.headers.get('content-range'),'bytes */4');
  const expired=await mf.dispatchFetch(origin+'/api/file/'+crypto.randomUUID()+'?save');
  assert.equal(expired.status,410);
  assert.equal(expired.headers.get('content-disposition'),null);
});

test('Pet and chat use the shared bucket and public key independently of parsing',async t=>{
  const mf = new Miniflare({
    modules:true, modulesRules:[{type:'ESModule',include:['**/*.js']}], scriptPath:'src/worker.js', compatibilityDate:'2026-03-01',
    r2Buckets:['FEEDBACK_BUCKET'], d1Databases:['PARSE_DB'],
    bindings:{TURNSTILE_SITE_KEY:'public',TURNSTILE_SECRET_KEY:'private'},
  });
  t.after(()=>mf.dispose());
  const get = path=>mf.dispatchFetch(origin + path);
  const bucket = await mf.getR2Bucket('FEEDBACK_BUCKET');
  for (const file of ['idle.webp','interact.webp','happy.webp']) {
    await bucket.put('pet/'+file,file);
    const res = await get('/api/pet/'+file+'?v=3');
    assert.equal(res.headers.get('content-type'),'image/webp');
    assert.equal(await res.text(),file);
  }
  assert.equal((await get('/api/pet/other.webp')).status,404);
  assert.deepEqual(await (await get('/api/turnstile-key')).json(),{ok:true,siteKey:'public'});
  const status = await (await get('/api/chat/status')).json();
  assert.equal(status.ok,true);
  assert.equal(status.humanRequired,true);
  assert.equal((await get('/api/chat/unknown')).status,404);
});

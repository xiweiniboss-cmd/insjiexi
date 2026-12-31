import test from 'node:test';
import assert from 'node:assert/strict';
import { instagramLink } from '../public/link.js';
import { extract, parse, mediaURL } from '../src/redfox.js';
import { ipLimitKey } from '../src/ip.js';

const reel = 'https://www.instagram.com/reel/Dasg6uZuD5B/';
const post = 'https://www.instagram.com/p/DRhvwVLAHAG/';
const video = 'https://scontent-cdg4-1.cdninstagram.com/clip.mp4';
const image = 'https://scontent.fbcdn.net/photo.jpg';

test('extract the public permalink without tracking parameters',()=>{
  assert.deepEqual(instagramLink('分享 '+reel+'?igsh=abc。'), {url:reel,post:false});
  assert.equal(instagramLink('https://instagr.am/abc/p/DRhvwVLAHAG').url,post);
  for (const link of ['https://instagram.com.invalid/p/12345/', 'https://instagram.com/user/',
    'https://user@instagram.com/reel/abcde/', 'https://instagram.com/stories/abc/12345/']) {
    assert.equal(instagramLink(link),null);
  }
});
test('only Instagram media hosts via HTTPS',()=>{
  for (const value of ['https://cdninstagram.com.example.org/', 'https://127.0.0.1/', 'http://fbcdn.net/test','https://user@fbcdn.net/']) {
    assert.equal(mediaURL(value),null);
  }
});
test('RedFox video download and post detail use different bodies and exactly one request',async()=>{
  for (const url of [post,reel]) {
    let calls = 0;
    const result = await parse(instagramLink(url),'test-key',async(endpoint,init)=>{
      calls++;
      assert.equal(init.headers.REDFOX_API_KEY,'test-key');
      assert.equal(endpoint,'https://redfox.hk/story/api/'+(url===post?'ins/postDetail':'parseWork/videoDownload/instagram'));
      assert.deepEqual(JSON.parse(init.body),url===post?{codeOrUrl:url}:{url});
      return Response.json({code:2000,data:url===post ? {isVideo:true,imageUrl:image,videoUrl:video} :
        {resources:[{type:'video',downloadUrl:video}],videoUrl:video,cover:image}});
    });
    assert.equal(calls,1);
    assert.deepEqual(result.items,[{type:'video',url:video},{type:'cover',url:image}]);
  }
});
test('handle images, mixed content, empty and private posts',async()=>{
  assert.deepEqual(extract({imageUrl:image}),[{type:'image',url:image}]);
  assert.deepEqual(extract({carouselMedia:[{imageUrl:image},{videoUrl:video}]}).map(i=>i.type),['image','video']);
  assert.deepEqual(extract({cover:image}),[]);
  assert.equal(await parse(instagramLink(post),'key',async()=>Response.json({code:2000,data:{user:{isPrivate:true},imageUrl:image}})),null);
});
test('IPv6 addresses share a /64 quota',()=>{
  assert.equal(ipLimitKey('2001:db8::1'),ipLimitKey('2001:db8:0:0:1::f'));
});

test('分享文案紧贴链接时保留作品地址，完整校验域名', () => {
  const link = 'https://www.instagram.com/p/DRhvwVLAHAG/';
  for (const text of ['分享【' + link + '】，点击打开。', '《' + link + '》', '看 ' + link + '；分享']) {
    assert.equal(instagramLink(text)?.url, link);
  }
  assert.equal(instagramLink(link.replace('.com/', '.com。example.org/')), null);
});

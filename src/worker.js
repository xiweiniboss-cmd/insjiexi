import { createBlocklist } from './blocklist.js';
import { logParse } from './parse-log.js';
import { mediaUnconsumed, mediaDispatch, mediaTask } from './media-dispatch.js';
import { DurableObject } from 'cloudflare:workers';
import { instagramLink } from '../public/link.js';
import { ipLimitKey } from './ip.js';
import { parse, mediaURL } from './redfox.js';
import { signFiles, verifyFile } from './file-token.js';
import { createLiveChat } from './live-chat.js';

const checkBlocklist = createBlocklist();
const chat = createLiveChat('ins', {checkBlocklist});
function isBlocked(request, env) {
  const headers = request.headers;
  return checkBlocklist(env.PARSE_DB, headers.get('CF-Connecting-IP'),
    headers.get('X-Device-Id')?.slice(0,36), headers.get('X-Device-Fp'));
}
const day = t => Math.floor((t + 8*3600000) / 86400000);
const limit = 30;
function christmasUnlimited(d) {
  return d >= day(Date.parse('2026-12-25T00:00:00+08:00')) &&
         d < day(Date.parse('2027-01-02T00:00:00+08:00'));
}
const reply = (data, status = 200) => Response.json(data, {status, headers:{'Cache-Control':'no-store'}});
const fail = (error, status) => reply({error}, status);

// 一个站点共用一个实例。同步 SQLite 操作在请求间不会交错。
export class Quota extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS counters(id TEXT PRIMARY KEY, d INTEGER, n INTEGER, last INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS holds(token TEXT PRIMARY KEY, ip TEXT NOT NULL, d INTEGER NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS holds_day_ip ON holds(d,ip)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, url TEXT, expires INTEGER)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS counters_day ON counters(d)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS files_expires ON files(expires)');
  }
  count(id, d) {
    const row = this.sql.exec('SELECT * FROM counters WHERE id=?', id).toArray()[0];
    return { n: row?.d === d ? row.n : 0, last: row?.last || 0 };
  }
  pending(ip, d) {
    return this.sql.exec('SELECT COUNT(*) AS n FROM holds WHERE d=? AND ip=?',d,ip).one().n;
  }
  status(ip) {
    const d = day(Date.now());
    // 旧库可能已有超额记录，保留原始计数。
    const available = limit - this.count(ip,d).n - this.pending(ip,d);
    return {...(christmasUnlimited(d) ? {unlimited:true} : {}), remaining: Math.max(0,available), total: this.count('total', 0).n};
  }
  reserve(ip,refresh=false) {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now(), d = day(now);
      const site = this.count('site', d), user = this.count(ip, d);
      const cap = Number(this.env.DAILY_SITE_LIMIT);
      if (!Number.isSafeInteger(cap) || site.n >= cap) return {error:'本站今日额度已用完，请明天再来。'};
      if (!refresh && !christmasUnlimited(d) && user.n >= limit) return {error:'今日解析次数已用完，请明天再来。'};
      const wait = Math.ceil((user.last + 60000 - now)/1000);
      if (!refresh && wait > 0) return {error:'请在 ' + wait + ' 秒后再试。'};
      if (!refresh && !christmasUnlimited(d) && user.n + this.pending(ip,d) >= limit) return {error:'解析处理中，请稍后再试。'};
      const token = crypto.randomUUID();
      this.sql.exec('INSERT INTO holds VALUES(?,?,?)',token,ip,d);
      this.sql.exec('INSERT OR REPLACE INTO counters VALUES(?,?,?,?),(?,?,?,?)',
        'site',d,site.n+1,now,ip,d,user.n,refresh ? user.last : now);
      // 保留昨日预留以接收跨日结果。未知结果不在当日按超时释放。
      this.sql.exec('DELETE FROM holds WHERE d<?',d-1);
      this.sql.exec("DELETE FROM counters WHERE id!='total' AND d<?", d-1);
      this.sql.exec('DELETE FROM files WHERE expires <= ?',now);
      return {token};
    });
  }
  release(ip, token, unspent = false) {
    this.ctx.storage.transactionSync(() => {
      const hold = this.sql.exec('DELETE FROM holds WHERE token=? AND ip=? RETURNING d',token,ip).toArray()[0];
      // Only a local rejection before fetch refunds the matching day's reservation.
      if (hold && unspent) this.sql.exec("UPDATE counters SET n=n-1 WHERE id='site' AND d=? AND n>0",hold.d);
    });
  }
  async success(ip, token, items,refresh=false) {
    const expires = Date.now()+1800000;
    this.ctx.storage.transactionSync(() => {
      const hold = this.sql.exec('DELETE FROM holds WHERE token=? AND ip=? AND d>=? RETURNING d',
        token,ip,day(Date.now())-1).toArray()[0];
      if (!hold) throw new Error('Invalid or settled reservation');
      // 新日已有准入时，旧日回写只增加累计成功数。
      if(!refresh) this.sql.exec("UPDATE counters SET n=n+1 WHERE id=? AND d=?",ip,hold.d);
      if(!refresh) this.sql.exec("INSERT OR REPLACE INTO counters VALUES('total',0,?,0)",this.count('total',0).n+1);
      for (const item of items) {
        item.id = crypto.randomUUID();
        this.sql.exec('INSERT INTO files VALUES(?,?,?)',item.id,item.url,expires);
      }
    });
    // During rollout, calls from older Workers can still insert UUID records.
    if (items.length) {
      const alarm = await this.ctx.storage.getAlarm();
      const next = this.sql.exec('SELECT MIN(expires) AS t FROM files').one().t;
      if (next && (alarm == null || next < alarm)) await this.ctx.storage.setAlarm(next);
    }
    return {items, ...this.status(ip)};
  }
  async alarm() {
    this.sql.exec('DELETE FROM files WHERE expires <= ?', Date.now());
    const next = this.sql.exec('SELECT MIN(expires) AS t FROM files').one().t;
    if (next) await this.ctx.storage.setAlarm(next);
  }
  lookup(id) {
    return this.sql.exec('SELECT url FROM files WHERE id=? AND expires>?',id,Date.now()).toArray()[0]?.url || null;
  }
}

// BEGIN shared/backend/media-range.js
// A decompressed 206 or an unrelated slice cannot be appended to a local file.
// Accept a shorter prefix of the requested interval (some CDNs cap each part).
function validMediaPart(response, request) {
  const headers = response.headers;
  if ((headers.get('Content-Encoding') || 'identity').toLowerCase() !== 'identity') return false;
  const actual = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(headers.get('Content-Range') || '');
  const wanted = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get('Range') || '');
  if (!actual || !wanted || !(wanted[1] || wanted[2])) return false;
  const start = Number(actual[1]), end = Number(actual[2]);
  const total = actual[3] === '*' ? null : Number(actual[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return false;
  if (total !== null && (!Number.isSafeInteger(total) || end >= total)) return false;
  const length = headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) !== end - start + 1)) return false;
  if (wanted[1]) return start === Number(wanted[1]) && (!wanted[2] || end <= Number(wanted[2]));
  return total !== null && start === Math.max(0, total - Number(wanted[2])) && end === total - 1;
}
// END shared/backend/media-range.js

async function download(request, target, save) {
  const url = mediaURL(target);
  if (!url) return fail('下载链接已过期，请重新解析。',410);
  const headers = {'Accept-Encoding':'identity'};
  const range = request.headers.get('Range');
  if (range && /^bytes=(?:\d+-\d*|-\d+)$/.test(range)) headers.Range = range;
  const ifRange = request.headers.get('If-Range');
  if (headers.Range && ifRange && ifRange.length <= 512) headers['If-Range'] = ifRange;
  // Bound connection/header latency without cutting off a long streaming transfer.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 15000);
  let res;
  try {
    const signal = request.signal && AbortSignal.any
      ? AbortSignal.any([request.signal, timeout.signal]) : timeout.signal;
    res = await fetch(url,{headers,redirect:'manual',signal});
  } finally { clearTimeout(timer); }
  if (res.status === 416) {
    await res.body?.cancel().catch(()=>{});
    const denied = new Headers({'Cache-Control':'no-store'});
    if (res.headers.has('content-range')) denied.set('Content-Range',res.headers.get('content-range'));
    return new Response(null,{status:416,headers:denied});
  }
  const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const ext = new Map([['image/jpeg','jpg'],['image/webp','webp'],['image/png','png'],
    ['image/avif','avif'],['video/mp4','mp4'],['video/webm','webm'],['video/quicktime','mov']]).get(type);
  if (![200,206].includes(res.status) || !ext || !res.body || (res.status === 206 && !validMediaPart(res, request))) {
    await res.body?.cancel().catch(()=>{});
    return fail('下载失败，请打开原文件保存。',502);
  }
  const out = new Headers({'Content-Type':type,'X-Content-Type-Options':'nosniff',
    'Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin'});
  if (res.status === 206) out.set('Content-Range',res.headers.get('content-range'));
  for (const name of ['content-length','accept-ranges','etag','last-modified']) {
    if (res.headers.has(name)) out.set(name,res.headers.get(name));
  }
  if (save) out.set('Content-Disposition','attachment; filename="ins-'+Date.now()+'.'+ext+'"');
  if ((res.headers.get('content-encoding') || 'identity').toLowerCase() !== 'identity') {
    for (const key of ['etag','last-modified','content-length','accept-ranges']) out.delete(key);
  }
  return new Response(res.body,{status:res.status,headers:out});
}

async function readBody(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = '', bytes = 0;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 16384) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, {stream:true});
  }
  try { return JSON.parse(text + decoder.decode()); } catch { return null; }
}

async function handle(request, env, ctx) {
  const u = new URL(request.url);
  if (u.pathname === '/api/turnstile-key' && request.method === 'GET') {
    const siteKey = env.TURNSTILE_SITE_KEY || '';
    return reply({ok: !!siteKey && !!env.TURNSTILE_SECRET_KEY, siteKey});
  }
  if (u.pathname.startsWith('/api/chat/') || u.pathname.startsWith('/api/pet/')) {
    return (await chat.handle(request, env)) ?? fail('请求无效。', 404);
  }
  const ip = ipLimitKey(request.headers.get('CF-Connecting-IP'));
  if (!ip) return fail('无法确认客户端地址，请稍后再试。',503);
  if (u.pathname.startsWith('/api/file/') && request.method === 'GET') {
    const id = u.pathname.slice('/api/file/'.length);
    const target = /^[a-f0-9-]{36}$/.test(id)
      ? await env.QUOTA.getByName('insjiexi').lookup(id)
      : await verifyFile(env, u.origin, id);
    if (target && await isBlocked(request,env)) return fail('访问受限。',403);
    const response = await download(request, target, u.searchParams.has('save'));
    if (response.status === 416) return response;
    if (!response.ok) return new Response((await response.json()).error, {status:response.status,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});
    return response;
  }
  const quota = env.QUOTA.getByName('insjiexi');
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(ip));
  const client = btoa(String.fromCharCode(...new Uint8Array(digest)));
  const siteKey = env.TURNSTILE_SITE_KEY || '';
  // 与其他解析站一致：人机验证 fail-closed，两个 Turnstile 密钥没配齐就拒绝解析。
  const verified = !!siteKey && !!env.TURNSTILE_SECRET_KEY;
  const ready = !!env.REDFOX_API_KEY && verified;
  if (u.pathname === '/api/status' && request.method === 'GET') {
    return reply({...await quota.status(client), siteKey, ready});
  }
  if (u.pathname !== '/api/parse' || request.method !== 'POST') return fail('请求无效。',404);
  if (request.headers.get('Origin') !== u.origin) return fail('请在本站提交链接。',403);
  if (!/^application\/json(;|$)/i.test(request.headers.get('Content-Type') || '') ||
      Number(request.headers.get('Content-Length')) > 16384) {
    return fail('请粘贴完整的作品链接。',400);
  }
  const body = await readBody(request);
  const link = instagramLink(body?.url);
  if (!link) return fail('请输入 Instagram 公开帖子或 Reels 链接。',400);
  if (!ready) return fail('解析服务尚未配置。',503);
  if (await isBlocked(request,env)) return fail('访问受限。',403);
  {
    if (typeof body.token !== 'string' || !body.token || body.token.length > 2048) return mediaUnconsumed(request, fail('请先完成人机验证。',403));
    let v;
    try {
      const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{
        method:'POST', redirect: 'manual',body:new URLSearchParams({secret:env.TURNSTILE_SECRET_KEY,response:body.token,
          remoteip:request.headers.get('CF-Connecting-IP') || ''}), signal:AbortSignal.timeout(10000)
      });
      if (!res.ok) return fail('验证服务暂时不可用，请稍后再试。',503);
      v = await res.json();
    } catch { return fail('验证服务暂时不可用，请稍后再试。',503); }
    if (v?.success !== true || v.hostname !== u.hostname || v.action !== 'parse') return mediaUnconsumed(request, fail('验证失败，请重试。',403));
  }
  const task=await mediaTask(request,env,ctx,'ins',link.url);
  if(task.error)return task.error;
  const slot = await quota.reserve(client,task.renew);
  if (slot.error) return fail(slot.error,429);
  let response;
  try { response = await parseAdmitted(request,env,ctx,link,task,quota,client,slot); }
  finally { logParse(request, env, ctx, link.url, response?.status ?? 502); }
  return response;
}

async function parseAdmitted(request,env,ctx,link,task,quota,client,slot) {
  let data, items, attempted = false;
  try {
    const send = mediaDispatch(request, env, ctx, () => { attempted = true; });
    data = await parse(link,env.REDFOX_API_KEY,send);
    if (data) items = await signFiles(env, new URL(request.url).origin, data.items);
  } catch (error) {
    if (!error.protectedStatus) throw error;
    const r = fail(error.message,error.protectedStatus);
    r.headers.set('Retry-After',String(error.retry));
    return r;
  } finally {
    // 仅解析失败释放。success 的响应丢失时不能推断事务是否已经提交。
    if (!items) await quota.release(client,slot.token,!attempted);
  }
  if (!data) return fail('没有可下载的媒体，请检查作品是否公开。',422);
  return task.finish(reply({title:data.title, ...await quota.success(client,slot.token,[],task.renew), items}));
}
export default {
  async fetch(request,env,ctx) {
    try { return await handle(request,env,ctx); }
    catch { return fail('服务暂时不可用，请稍后再试。',502); }
  }
};

import { instagramLink } from './link.js';

const byId = id => document.getElementById(id);
const input = byId('urlInput');
const parseButton = byId('parseBtn');
const preview = document.querySelector('.jx-still');
const emptyPreview = [...preview.children];
const pager = document.querySelector('.pager');
const error = message => { byId('errorMsg').textContent = message; };
let items = [], position = 0, widget, ready = false;

function counts(data) {
  byId('quotaCount').textContent = data.remaining;
  byId('parseCount').textContent = data.total.toLocaleString('zh-CN');
}
function clearPreview() {
  preview.replaceChildren(...emptyPreview);
  byId('result').hidden = true;
  byId('original').removeAttribute('href');
  byId('dlBtn').removeAttribute('href');
  items = [];
  error('');
}
function show(index) {
  position = index;
  const item = items[index];
  const path = '/api/file/' + item.id;
  const label = {video:'视频', image:'图片', cover:'封面'}[item.type];
  const media = document.createElement(item.type === 'video' ? 'video' : 'img');
  if (item.type === 'video') {
    media.playsInline = true;
    media.controls = true;
    media.preload = 'metadata';
    const cover = items.find(i => i.type === 'cover');
    if (cover) media.poster = '/api/file/' + cover.id;
  } else media.alt = label + '预览';
  error('');
  media.onerror = () => {
    if (media.isConnected) error('预览加载失败，请点「打开原文件」尝试保存。');
  };
  media.src = path;
  preview.replaceChildren(media);
  byId('result').hidden = false;
  pager.hidden = items.length === 1;
  byId('page').textContent = (index + 1) + ' / ' + items.length;
  byId('prev').disabled = index === 0;
  byId('next').disabled = index === items.length - 1;
  byId('dlBtn').href = path + '?save';
  byId('dlBtn').textContent = '下载' + label;
  byId('original').href = item.url;
}

byId('prev').onclick = () => show(position - 1);
byId('next').onclick = () => show(position + 1);
input.oninput = clearPreview;
byId('clearBtn').onclick = () => {
  input.value = '';
  clearPreview();
  input.focus();
};
byId('pasteBtn').onclick = async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (input.disabled) return;
    if (!text) return error('剪贴板里没有文字。');
    input.value = text.slice(0, input.maxLength);
    clearPreview();
  } catch {
    error('无法访问剪贴板，请在输入框中手动粘贴。');
    input.focus();
  }
};

function busy(value) {
  for (const el of [parseButton,input,byId('pasteBtn'),byId('clearBtn')]) el.disabled = value;
  parseButton.textContent = value ? '正在解析…' : '开始解析';
}
parseButton.onclick = async () => {
  const link = instagramLink(input.value);
  if (!link) {
    input.focus();
    return error('请粘贴 Instagram 公开帖子或 Reels 的完整链接。');
  }
  if (!ready) return error('解析服务尚未配置，请稍后再试。');
  const token = widget === undefined ? '' : window.turnstile.getResponse(widget);
  if (widget !== undefined && !token) return error('请先完成人机验证。');
  clearPreview();
  busy(true);
  try {
    const response = await fetch('/api/parse',{
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({url:link.url,token}), signal:AbortSignal.timeout(40000)
    });
    const data = await response.json();
    if (!response.ok) return error(data.error || '解析失败，请稍后重试。');
    counts(data);
    items = data.items;
    byId('caption').textContent = data.title;
    show(0);
    if (matchMedia('(max-width: 959px)').matches) {
      document.querySelector('.jx-moment').scrollIntoView({block:'start'});
    }
  } catch {
    error('连接超时或网络异常，请稍后重试。');
  } finally {
    busy(false);
    if (widget !== undefined) window.turnstile.reset(widget);
  }
};

async function start() {
  const prefill = new URLSearchParams(location.hash.slice(1)).get('url');
  if (prefill && instagramLink(prefill)) input.value = prefill.slice(0,input.maxLength);
  const res = await fetch('/api/status', {signal:AbortSignal.timeout(12000)});
  if (!res.ok) throw new Error();
  const data = await res.json();
  counts(data);
  if (data.siteKey && data.ready) {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    await new Promise((resolve,reject) => {
      script.onload = resolve;
      script.onerror = reject;
      document.head.append(script);
    });
    widget = window.turnstile.render('#tsParseWidget',{
      sitekey:data.siteKey, action:'parse', size:innerWidth < 400 ? 'compact' : 'normal'
    });
  }
  ready = data.ready;
  if (!ready) error('解析服务尚未配置，暂时无法下载。');
  busy(false);
}
start().catch(() => error('服务加载失败，请刷新页面重试。'));

import { downloadControls } from './download.js';
import { fetchStatus, verificationBox } from './verification.js';
import { instagramLink } from './link.js';

const byId = id => document.getElementById(id);
const input = byId('urlInput');
const parseButton = byId('parseBtn');
const downloads = downloadControls(byId('dlBtn'), byId('dlProgress'), byId('dlStatus'), byId('manualDownload'));
const preview = document.querySelector('.jx-still');
const emptyPreview = [...preview.children];
const pager = document.querySelector('.pager');
const error = message => { byId('errorMsg').textContent = message; };
let items = [], position = 0, parsing = false;
let pendingLink = null;
const box = verificationBox(byId('tsParseWidget'), beginStatus, state => {
  if (!pendingLink) return;
  byId('verificationHelp').hidden = !state.message;
  byId('verificationMessage').textContent = state.message;
  parseButton.textContent = state.label;
  if (state.token) {
    const link = pendingLink;
    cancelVerification();
    submit(link, state.token);
  }
});
function cancelVerification() {
  pendingLink = null;
  box.cancel();
  byId('verificationHelp').hidden = true;
  parseButton.disabled = false;
  parseButton.textContent = '开始解析';
}
byId('retryVerification').onclick = () => {
  if (pendingLink) box.start();
};

const quotaNote = document.createElement('span');
quotaNote.setAttribute('role', 'status');
byId('parseCount').parentElement.append(quotaNote);
const dayMs = 86400000;
const offset = 8 * 3600000;
const beijingDay = (time = Date.now()) => Math.floor((time + offset) / dayMs);
let quotaVersion = 0, quotaDay, midnightTimer;

function counts(data) {
  if (!Number.isSafeInteger(data?.remaining) || data.remaining < 0 || data.remaining > 30 ||
      !Number.isSafeInteger(data.total) || data.total < 0) return false;
  byId('quotaCount').textContent = data.remaining;
  byId('parseCount').textContent = data.total.toLocaleString('zh-CN');
  quotaNote.textContent = '';
  quotaDay = beijingDay();
  quotaVersion++;
  return true;
}

// 在请求发出时排序。解析成功也会使所有较早的状态查询失效。
function beginStatus() {
  const version = ++quotaVersion;
  quotaDay = beijingDay();
  return data => {
    if (version !== quotaVersion || quotaDay !== beijingDay()) return;
    if (data?.ready !== true || !counts(data)) quotaNote.textContent = '（额度可能未同步）';
  };
}
function refreshStatus() {
  const receive = beginStatus();
  fetchStatus().then(receive, () => receive(null));
}
function checkDay() {
  clearTimeout(midnightTimer);
  if (document.hidden) return;
  // 在途解析结束时会返回最新额度或补查，无需并行查询。
  if (quotaDay !== beijingDay() && !parsing) refreshStatus();
  midnightTimer = setTimeout(checkDay, dayMs - (Date.now() + offset) % dayMs);
}

function clearPreview() {
  if (pendingLink) cancelVerification();
  preview.replaceChildren(...emptyPreview);
  byId('result').hidden = true;
  byId('original').removeAttribute('href');
  downloads.clear();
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
  downloads.select(path, label, item.type === 'video');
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
  parsing = value;
  for (const el of [input,byId('pasteBtn'),byId('clearBtn'),byId('retryVerification')]) el.disabled = value;
  parseButton.disabled = value;
  parseButton.textContent = value ? '正在解析…' : '开始解析';
}
parseButton.onclick = () => {
  if (pendingLink || parsing) return;
  const link = instagramLink(input.value);
  if (!link) {
    input.focus();
    return error('请粘贴 Instagram 公开帖子或 Reels 的完整链接。');
  }
  clearPreview();
  pendingLink = link;
  parseButton.disabled = true;
  box.start();
};

async function submit(link, token) {
  busy(true);
  const startedDay = beijingDay();
  let synced = false;
  try {
    const response = await fetch('/api/parse',{
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({url:link.url,token}), signal:AbortSignal.timeout(40000)
    });
    const data = await response.json();
    if (!response.ok) return error(data?.error || '解析失败，请稍后重试。');
    // 跨日时，零点前生成、零点后才送达的响应只能用于预览。
    const sent = Date.parse(response.headers?.get('Date'));
    const stale = startedDay !== beijingDay() && beijingDay(sent) < beijingDay();
    synced = !stale && counts(data);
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
    if (!synced) refreshStatus();
  }
}

const prefill = new URLSearchParams(location.hash.slice(1)).get('url');
if (prefill && instagramLink(prefill)) input.value = prefill.slice(0,input.maxLength);
// The initial quota lookup never contacts Turnstile or starts a parse.
parseButton.disabled = false;
refreshStatus();
document.addEventListener('visibilitychange', checkDay);
checkDay();

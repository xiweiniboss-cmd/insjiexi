import { localHistory } from './history.js';
import { downloadControls } from './download.js?v=save9';
import { fetchStatus, verificationBox, loadTurnstile } from './verification.js';
import { instagramLink } from './link.js';

const byId = id => document.getElementById(id);
const input = byId('urlInput');
function warmVerification() { loadTurnstile().catch(() => {}); }
input.addEventListener('focus', warmVerification, {once:true});
byId('pasteBtn').addEventListener('pointerdown', warmVerification, {once:true});
const parseButton = byId('parseBtn');
const downloads = downloadControls(byId('dlBtn'), byId('downloadFill'), byId('dlStatus'), byId('manualDownload'));
const preview = document.querySelector('.jx-still');
const emptyPreview = [...preview.children];
const pager = document.querySelector('.pager');
const error = message => { byId('errorMsg').textContent = message; };
let items = [], position = 0, parsing = false;
let pendingLink = null;
const box = verificationBox(byId('tsParseWidget'), statusForVerification, state => {
  if (!pendingLink) return;
  byId('verificationHelp').hidden = !state.message;
  byId('verificationMessage').textContent = state.message;
  parseButton.textContent = state.label;
  if (state.token) {
    const {link, op} = pendingLink;
    pendingLink = null;
    cancelVerification();
    if (op && !op.current()) { op.finish(); return; }
    submit(link, state.token, op);
  }
});
function cancelVerification() {
  pendingLink?.op?.finish();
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
quotaNote.id = 'quotaNote';
quotaNote.setAttribute('role', 'status');
byId('parseCount').parentElement.append(quotaNote);
const dayMs = 86400000;
const offset = 8 * 3600000;
const beijingDay = (time = Date.now()) => Math.floor((time + offset) / dayMs);
let quotaVersion = 0, snapshotDay, lastAttemptAt, midnightTimer;
let settlementNote = '';
let lastReady, statusPending;

function counts(data) {
  if (!Number.isSafeInteger(data?.remaining) || data.remaining < 0 || data.remaining > 30 ||
      !Number.isSafeInteger(data.total) || data.total < 0) return false;
  byId('quotaCount').textContent = data.unlimited === true ? '∞' : data.remaining;
  byId('parseCount').textContent = data.total.toLocaleString('zh-CN');
  quotaNote.textContent = settlementNote;
  snapshotDay = beijingDay();
  quotaVersion++;
  return true;
}

// 在请求发出时排序。解析成功也会使所有较早的状态查询失效。
function beginStatus() {
  const version = ++quotaVersion;
  lastAttemptAt = Date.now();
  const day = beijingDay(lastAttemptAt);
  return data => {
    if (version !== quotaVersion || day !== beijingDay()) return;
    if (data?.ready === true && counts(data)) lastReady = data;
    else {
      lastReady = null;
      quotaNote.textContent = '（额度可能未同步）' + settlementNote;
    }
  };
}
function refreshStatus() {
  const receive = beginStatus();
  const lookup = fetchStatus().catch(() => null).then(data => {
    if (statusPending === lookup) statusPending = null;
    receive(data);
    return data;
  });
  statusPending = lookup;
  return lookup;
}

function statusForVerification() {
  // Reuse only a recent, successful same-day snapshot. Server-side verification
  // and quota admission remain mandatory on every submission.
  if (!settlementNote && beijingDay(lastAttemptAt) === beijingDay()) {
    if (statusPending) return statusPending;
    const age = Date.now() - lastAttemptAt;
    if (lastReady?.siteKey && age >= 0 && age < 300000) return lastReady;
  }
  return refreshStatus();
}
function checkDay() {
  clearTimeout(midnightTimer);
  if (document.hidden) return;
  // 新日查询失败后允许下次恢复可见时重试，短时间内的重复事件只触发一次。
  const now = Date.now(), today = beijingDay(now);
  const recent = beijingDay(lastAttemptAt) === today && now - lastAttemptAt < 30000;
  if (snapshotDay !== today && !parsing && !recent) refreshStatus();
  midnightTimer = setTimeout(checkDay, dayMs - (now + offset) % dayMs);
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
    media.preload = 'none';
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
  input.value = ''; globalThis.JxParseFetch?.edited?.();
  clearPreview();
  input.focus();
};
byId('pasteBtn').onclick = async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (input.disabled) return;
    if (!text) return error('剪贴板里没有文字。');
    input.value = text.slice(0, input.maxLength); globalThis.JxParseFetch?.edited?.();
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
  const op = globalThis.JxParseFetch?.begin?.(link.url);
  if (op === null) return;
  pendingLink = {link, op};
  parseButton.disabled = true;
  box.start();
};

async function submit(link, token, op) {
  busy(true);
  const startedDay = beijingDay();
  let synced = false, settlementUnknown = true;
  try {
    const response = await (op ? op.fetch : fetch)('/api/parse',{
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({url:link.url,token}), signal:AbortSignal.timeout(40000)
    });
    const data = await response.json();
    // 5xx 即使带有完整的 JSON，也无法确认解析是否已结算。
    settlementUnknown = response.status >= 500;
    if (!response.ok) return error(data?.error || '解析失败，请稍后重试。');
    // HTTP Date 不能证明额度的结算日期。跨日只用解析结果，另查今日额度。
    synced = !response.headers.get('X-Jx-Reuse') && startedDay === beijingDay() && counts(data);
    if (op && !op.current()) return;
    if (!op?.renewing) history.remember(link.url);
    items = data.items;
    byId('caption').textContent = data.title;
    show(0);
    if (matchMedia('(max-width: 959px)').matches) {
      document.querySelector('.jx-moment').scrollIntoView({block:'start'});
    }
  } catch {
    error('连接超时或网络异常，请稍后重试。');
  } finally {
    if (settlementUnknown) {
      settlementNote = '（此前解析结算未确认，次数仅为快照）';
      quotaNote.textContent = settlementNote;
    }
    op?.finish();
    busy(false);
    if (!synced) refreshStatus();
  }
}

const history = localHistory(url => {
  if (parsing) return;
  clearPreview();
  input.value = url;
  globalThis.JxParseFetch?.edited?.();
  input.focus();
});

const prefill = new URLSearchParams(location.hash.slice(1)).get('url');
if (prefill && instagramLink(prefill)) {
  input.value = prefill.slice(0,input.maxLength);
  globalThis.JxParseFetch?.edited?.();
}
// The initial quota lookup never contacts Turnstile or starts a parse.
parseButton.disabled = false;
refreshStatus();
document.addEventListener('visibilitychange', checkDay);
checkDay();

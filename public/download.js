// 同系列站点以 100 MiB 为界，避免把长视频整个读进手机内存。
const MAX_BUFFER = 100 * 1024 * 1024;
const extensions = new Map([
  ['video/mp4','mp4'], ['video/webm','webm'], ['video/quicktime','mov'],
  ['image/jpeg','jpg'], ['image/png','png'], ['image/webp','webp'], ['image/avif','avif']
]);

export function formatBytes(n) {
  return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.ceil(n / 1024) + ' KB';
}

export async function prepareFile(path, video, signal, progress) {
  const href = path + '?save';
  // Start reading immediately. A second size probe must not stall an open stream.
  if (video && typeof window !== 'undefined' && window.JxVideoSave?.readVideo) {
    let ext = 'mp4';
    const blob = await window.JxVideoSave.readVideo(href, signal, progress, {
      timeout:30000, cache:'no-store',
      accept(type) {
        if (!type.startsWith('video/') || !extensions.has(type)) return false;
        ext = extensions.get(type);
        return true;
      }
    });
    const filename = 'ins_' + Date.now() + '.' + ext;
    if (!blob) return {href, filename, total:0};
    return {file:new File([blob], filename, {type:blob.type}), filename, total:blob.size};
  }
  const res = await fetch(href, {signal, cache:'no-store'});
  const type = res.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  const ext = extensions.get(type);
  let total = Number(res.headers.get('Content-Length'));
  const filename = 'ins_' + Date.now() + '.' + ext;
  // 预览可以是分段数据，保存只接受完整响应。
  if (res.status !== 200 || res.headers.has('Content-Range') || !ext ||
      video !== type.startsWith('video/') || !res.body ||
      (res.headers.has('Content-Length') && !(total > 0))) {
    res.body?.cancel().catch(()=>{});
    throw new Error(res.status === 410 ? 'expired' : 'invalid');
  }
  // 部分 CDN 的完整响应未声明长度，但范围响应仍可提供总长度。
  if (!total && video) {
    try {
      const probe = await fetch(href, {headers:{Range:'bytes=0-0'}, signal, cache:'no-store'});
      if (probe.status === 206) {
        total = Number(probe.headers.get('Content-Range')?.match(/\/(\d+)$/)?.[1]) || 0;
      }
      probe.body?.cancel().catch(()=>{});
    } catch (error) {
      if (signal.aborted) {
        res.body.cancel().catch(()=>{});
        throw error;
      }
    }
  }
  if (!Number.isSafeInteger(total) || total < 0 || (!video && !total) || total > MAX_BUFFER) {
    res.body.cancel().catch(()=>{});
    return {href, filename, total};
  }
  const chunks = [];
  const reader = res.body.getReader();
  let received = 0, nextPaint = 0;
  const cancel = () => reader.cancel().catch(()=>{});
  signal.addEventListener('abort',cancel,{once:true});
  try {
    if (signal.aborted) { cancel(); throw new Error('cancelled'); }
    progress(0,total);
    while (true) {
      const {value,done} = await reader.read();
      if (signal.aborted) throw new Error('cancelled');
      if (done) break;
      received += value.byteLength;
      if (!total && received > MAX_BUFFER) {
        reader.cancel().catch(()=>{});
        return {href,filename,total};
      }
      if (total && received > total) {
        reader.cancel().catch(()=>{});
        throw new Error('invalid');
      }
      chunks.push(value);
      if (received === total || Date.now() >= nextPaint) {
        nextPaint = Date.now() + 80;
        progress(received,total);
      }
    }
  } finally {
    signal.removeEventListener('abort',cancel);
    reader.releaseLock();
  }
  if (total && received !== total) throw new Error('incomplete');
  total = received;
  const file = new File(chunks, filename, {type});
  const start = await file.slice(0,64).text();
  if (/^\s*[<{\[]/.test(start) || (video && file.size < 1024)) throw new Error('invalid');
  return {file,filename,total};
}

function canShare(file) {
  try {
    return !!(file && navigator.share && navigator.canShare?.({files:[file]}) &&
      (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || navigator.maxTouchPoints > 1));
  } catch { return false; }
}

export function downloadControls(button, bar, status, manual) {
  let current;
  const track = document.getElementById('downloadTrack');
  const fill = document.getElementById('downloadFill');
  function paint(pct) {
    if (window.JxVideoSave?.progress) {
      track.hidden = false;
      window.JxVideoSave.progress(fill, pct, pct === 100 ? () => { track.hidden = true; } : null);
    } else {
      bar.hidden = pct === 100;
    }
  }
  function clear() {
    window.JxVideoSave?.reset?.();
    clearTimeout(current?.timer);
    current?.controller?.abort();
    const oldURL = current?.objectURL;
    // Safari 在点击后仍可能读取对象 URL，切换预览时不要立即撤销。
    if (oldURL) setTimeout(()=>URL.revokeObjectURL(oldURL),60000);
    current = null;
    button.disabled = false;
    track.hidden = bar.hidden = manual.hidden = true;
    manual.removeAttribute('href');
    status.textContent = '';
  }
  async function save(job, fromTap) {
    const {file,total} = job.ready;
    if (job.video && !fromTap && window.JxVideoSave?.present(file, () => {
      if (current === job) select(job.path, job.label, job.video);
    })) {
      status.textContent = '视频下载完成。可再次点击保存，无需重新下载。';
      return;
    }
    if (canShare(file)) {
      const action = job.video ? '存储视频' : '存储图像';
      status.textContent = '请在系统菜单中选择「' + action + '」或「存储到文件」。';
      try {
        await navigator.share({files:[file],title:file.name});
        if (job.video) globalThis.JxVideoSave?.report?.('share');
        if (current === job) status.textContent = '已打开系统分享。也可以选择下方的浏览器下载。';
        return;
      } catch (e) {
        if (current !== job) return;
        if (e.name === 'AbortError' || (!fromTap && e.name === 'NotAllowedError')) {
          status.textContent = '文件已就绪（' + formatBytes(total) + '）。点上方按钮，再选「' + action + '」。';
          return;
        }
      }
    }
    if (job.video && !file && globalThis.JxVideoSave?.large?.(job.ready.href,job.ready.filename)) return;
    manual.click();
    status.textContent = '已请求浏览器下载' + (total ? '（' + formatBytes(total) + '）' : '') +
      '，请查看下载列表。未开始时可点下方链接重试。';
  }
  manual.onclick = () => {
    if (current?.video && current.ready?.file) globalThis.JxVideoSave?.report?.('save');
  };
  button.onclick = async () => {
    const job = current;
    if (!job || button.disabled) return;
    button.disabled = true;
    const armTimeout = () => {
      clearTimeout(job.timer);
      job.timer = setTimeout(()=>job.controller.abort(),30000);
    };
    try {
      const fromTap = !!job.ready;
      if (!job.ready) {
        status.textContent = '正在获取文件…';
        job.controller = new AbortController();
        armTimeout();
        paint(null);
        const ready = await prepareFile(job.path, job.video, job.controller.signal, (n,total)=>{
          if (current !== job) return;
          armTimeout();
          paint(total ? Math.min(99, Math.floor(n*100/total)) : null);
          if (total) {
            bar.max = total;
            bar.value = Math.min(n, total * 0.99);
            status.textContent = '下载中 ' + Math.min(99, Math.floor(n*100/total)) + '%（' +
              formatBytes(n) + ' / ' + formatBytes(total) + '）';
          } else {
            bar.removeAttribute('value');
            status.textContent = '下载中，已接收 ' + formatBytes(n);
          }
        });
        clearTimeout(job.timer);
        if (current !== job) return;
        if (job.controller.signal.aborted) throw new Error('timeout');
        job.controller = null;
        job.ready = ready;
        if (ready.file) job.objectURL = URL.createObjectURL(ready.file);
        manual.href = job.objectURL || ready.href;
        manual.download = ready.filename;
        if (ready.file) paint(100);
        else track.hidden = bar.hidden = true;
        manual.hidden = false;
      }
      button.textContent = canShare(job.ready.file) ? '点这里保存' + job.label : '重新下载' + job.label;
      await save(job,fromTap);
    } catch (e) {
      if (current !== job) return;
      track.hidden = bar.hidden = true;
      button.textContent = '重试下载';
      status.textContent = e.message === 'expired' ? '链接已过期，请重新解析。' :
        '下载未完成，请重试或打开原文件保存。';
    } finally {
      clearTimeout(job.timer);
      if (current === job) { job.controller?.abort(); job.controller = null; button.disabled = false; }
    }
  };
  function select(path,label,video) {
    clear();
    current = {path,label,video};
    button.textContent = '下载' + label;
  }
  window.addEventListener?.('pagehide', () => {
    if (current) select(current.path, current.label, current.video);
  });
  return {clear,select};
}

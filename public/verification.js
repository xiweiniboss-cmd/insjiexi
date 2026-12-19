let loading;
export function loadTurnstile() {
  if (window.turnstile?.render) return Promise.resolve(window.turnstile);
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timeout = setTimeout(fail, 15000);
    function fail() {
      clearTimeout(timeout);
      script.remove();
      reject(new Error('Turnstile unavailable'));
    }
    script.async = true;
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.onerror = fail;
    script.onload = () => {
      clearTimeout(timeout);
      if (window.turnstile?.render) resolve(window.turnstile);
      else fail();
    };
    document.head.append(script);
  }).finally(() => { loading = undefined; });
  return loading;
}

export async function fetchStatus() {
  const res = await fetch('/api/status', {signal:AbortSignal.timeout(12000)});
  if (!res.ok) throw new Error();
  return res.json();
}

export function verificationBox(container, beginStatus, update) {
  let api, widget, sitekey, size, timer;
  let generation = 0;
  const report = (label, message = '', token = '') => {
    clearTimeout(timer);
    update({label, message, token});
  };
  function discard() {
    clearTimeout(timer);
    generation++;
    if (widget != null) {
      try { api.remove(widget); } catch { /* Already removed by Turnstile. */ }
    }
    widget = undefined;
    container.replaceChildren();
  }
  const getSize = () => container.clientWidth >= 300 ? 'flexible' : 'compact';
  function render() {
    discard();
    const current = generation;
    // Ignore events from a previous widget after a retry or orientation change.
    const active = fn => (...args) => {
      if (current === generation) return fn(...args);
    };
    const wait = active(() => {
      report('请先完成人机验证');
      timer = setTimeout(active(() => report('请先完成人机验证', '验证卡住了？可以重新加载。')), 30000);
    });
    const fail = active(() => {
      report('等待重新验证', '验证失败，请检查网络后重试。');
      return true;
    });
    size = getSize();
    container.classList.toggle('compact', size === 'compact');
    wait();
    try {
      widget = api.render(container, {
        sitekey, action:'parse', language:'zh-cn', theme:['paper','rossi'].includes(window.document?.documentElement.dataset.skin) ? 'light' : 'dark', size,
        retry:'never', 'refresh-expired':'manual', 'refresh-timeout':'manual',
        callback:active(token => queueMicrotask(active(() => report('正在解析…', '', token)))),
        'before-interactive-callback':wait,
        'expired-callback':active(() => report('等待重新验证', '验证已过期，请重新验证。')),
        'timeout-callback':active(() => report('等待重新验证', '验证超时，请重试。')),
        'error-callback':fail,
        'unsupported-callback':active(() => report('验证不可用', '请更新浏览器或换个浏览器重试。')),
      });
      if (widget == null) fail();
    } catch { fail(); }
  }

  async function start() {
    discard();
    const current = generation;
    report('正在加载验证…');
    try {
      const receive = beginStatus();
      const data = await fetchStatus().catch(() => null);
      // 额度响应有独立的版本检查，取消验证只丢弃组件和令牌回调。
      receive?.(data);
      if (current !== generation) return;
      if (!data) throw new Error();
      if (data.ready !== true || !data.siteKey) {
        report('暂时无法解析', '服务尚未配置，请稍后重试。');
        return;
      }
      sitekey = data.siteKey;
      api = await loadTurnstile();
      if (current === generation) render();
    } catch {
      if (current === generation) report('验证未加载', '请检查网络或浏览器的拦截设置。');
    }
  }
  new ResizeObserver(() => {
    if (widget != null && container.clientWidth && size !== getSize()) render();
  }).observe(container);
  return {start, cancel:discard};
}

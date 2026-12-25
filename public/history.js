import { instagramLink } from './link.js';

// Off by default. Never persist media URLs, file credentials or verification tokens.
export function localHistory(restore) {
  const key = 'ins-links-v1';
  const byId = id => document.getElementById(id);
  const opt = byId('rememberLinks');
  const list = byId('localHistory');
  const clear = byId('clearHistory');
  const note = byId('historyNote');
  let links = [];
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(saved)) {
      opt.checked = true;
      links = [...new Set(saved.slice(0, 10).map(url => instagramLink(url)?.url).filter(Boolean))];
    }
  } catch { /* No persistent storage. */ }
  function render() {
    list.replaceChildren();
    clear.hidden = !links.length;
    for (const url of links) {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = new URL(url).pathname;
      button.onclick = () => restore(url);
      row.append(button);
      list.append(row);
    }
  }
  function save() {
    note.textContent = '';
    try {
      if (opt.checked) localStorage.setItem(key, JSON.stringify(links));
      else localStorage.removeItem(key);
    } catch { note.textContent = '无法更新本机历史，请检查浏览器设置。'; }
    render();
  }
  opt.onchange = () => {
    if (!opt.checked) links = [];
    save();
  };
  clear.onclick = () => { links = []; save(); };
  render();
  return {
    remember(url) {
      if (!opt.checked) return;
      const link = instagramLink(url);
      if (link) {
        links = [link.url, ...links.filter(item => item !== link.url)].slice(0, 10);
        save();
      }
    }
  };
}

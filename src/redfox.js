export function mediaURL(value) {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const u = new URL(value);
    if (u.href.length <= 8192 && u.protocol === 'https:' && !u.username && !u.password && !u.port &&
        /(^|\.)(cdninstagram\.com|fbcdn\.net|instagram\.com)$/.test(u.hostname)) return u.href;
  } catch {}
  return null;
}

export function extract(data) {
  const items = new Map();
  function add(value, type) {
    const url = mediaURL(value);
    if (url && !items.has(url) && items.size < 40) items.set(url, { type, url });
  }
  function read(item) {
    if (!item) return;
    const kind = String(item.type || item.mediaFormat || '').toLowerCase();
    if (['audio','mp3'].includes(kind)) return;
    const video = item.videoUrl || item.video_url;
    const image = item.imageUrl || item.image_url;
    const isImage = /^(photo|image|pic)$/.test(kind) || item.mediaType === 1;
    if (video) add(video, 'video');
    else if (item.downloadUrl) add(item.downloadUrl, isImage ? 'image' : 'video');
    else if (image && !item.isVideo && kind !== 'video') add(image, 'image');
    else if (isImage || kind === 'video') add(item.url, isImage ? 'image' : 'video');
  }
  for (const list of [data.resources, data.carouselMedia, data.carousel_media, data.children]) {
    if (Array.isArray(list)) list.forEach(read);
  }
  if (Array.isArray(data.images)) data.images.forEach(i => add(i?.url || i, 'image'));
  if (!items.size) read(data);
  add(data.cover || data.coverUrl || (data.isVideo && data.imageUrl), 'cover');
  if (![...items.values()].some(i => i.type !== 'cover')) return [];
  return [...items.values()];
}

export async function parse(link, key, send = fetch) {
  const path = link.post ? 'ins/postDetail' : 'parseWork/videoDownload/instagram';
  let parsed;
  const res = await send('https://redfox.hk/story/api/' + path, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(25000),
    headers: { 'Content-Type': 'application/json', REDFOX_API_KEY: key },
    body: JSON.stringify(link.post ? { codeOrUrl: link.url } : { url: link.url }),
  }, value => { parsed = value; });
  if (!res.ok) throw new Error('upstream unavailable');
  const { code, data } = parsed === undefined ? await res.json() : parsed;
  if (Number(code) !== 2000 || !data) throw new Error('parse failed');
  if (data.user?.isPrivate || data.isPrivate) return null;
  const items = extract(data);
  if (!items.length) return null;
  return { items, title: String(data.title || data.captionText || data.desc || '').slice(0, 200) };
}

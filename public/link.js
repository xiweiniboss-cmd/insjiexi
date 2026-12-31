export function instagramLink(text) {
  const links = String(text).match(/https?:\/\/[^\s"'<>/?#]+(?:[/?#][^\s"'<>，。；：？！）、】」』》〉”’…]*)?/gi) || [];
  for (const raw of links) {
    let u;
    try { u = new URL(raw.replace(/[)!?,.;}\]]+$/, '')); } catch { continue; }
    if (!/^(?:(?:www|m)\.)?(?:instagram\.com|instagr\.am)$/.test(u.hostname) ||
        u.protocol !== 'https:' || u.username || u.password || u.port) continue;
    const match = u.pathname.match(/^\/(?:[\w.]{1,30}\/)?(p|reels?|tv)\/([\w-]{5,40})\/?$/);
    if (!match) continue;
    const type = match[1] === 'reels' ? 'reel' : match[1];
    return { post: type === 'p', url: 'https://www.instagram.com/' + type + '/' + match[2] + '/' };
  }
  return null;
}

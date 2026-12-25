import { mediaURL } from './redfox.js';

const encoder = new TextEncoder();
const lifetime = 30 * 60 * 1000;
const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const decode = data => Uint8Array.from(atob(data.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));

// A deployment can rotate download links independently via INS_FILE_SECRET.
// Existing deployments use a domain-separated MAC under the required server key.
function keyFor(env) {
  const secret = env.INS_FILE_SECRET || env.REDFOX_API_KEY;
  if (!secret) throw new Error('Missing download key');
  return crypto.subtle.importKey('raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
const message = (origin, body) => encoder.encode('ins-file-v1\n' + origin + '\n' + body);

export async function signFiles(env, origin, items) {
  const expires = Date.now() + lifetime;
  const key = await keyFor(env);
  return Promise.all(items.map(async item => {
    const url = mediaURL(item.url);
    if (!url) throw new Error('Invalid media URL');
    const body = expires + '.' + encode(encoder.encode(url));
    const mac = await crypto.subtle.sign('HMAC', key, message(origin, body));
    return { ...item, id: body + '.' + encode(mac) };
  }));
}

export async function verifyFile(env, origin, id) {
  if (id.length > 11000 || !/^\d{13}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(id)) return null;
  const [expires, data, mac] = id.split('.');
  if (Number(expires) <= Date.now()) return null;
  try {
    const signature = decode(mac);
    if (encode(signature) !== mac || !await crypto.subtle.verify('HMAC', await keyFor(env),
      signature, message(origin, expires + '.' + data))) return null;
    return mediaURL(new TextDecoder().decode(decode(data)));
  } catch { return null; }
}

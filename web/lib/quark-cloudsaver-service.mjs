import { request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import { createCloudSaverSearch } from './quark-cloudsaver.mjs';

const SECRET = '/run/secrets/vipvideo-cloudsaver.json';

// The private Docker service is deliberately separate from all public transports.
// Neither the host nor the credential path can be supplied by a web request.
export function cloudSaverService({ file = process.env.CLOUDSAVER_CREDENTIALS_FILE, read = readFileSync, request = httpRequest } = {}) {
  if (!file) return;
  const unavailable = async () => Object.assign([], { reason: 'CloudSaver 连接配置不可用，请检查凭据文件' });
  if (file !== SECRET) return unavailable;
  let username, password;
  try {
    const raw = read(file, 'utf8');
    if (raw.length > 16384) return unavailable;
    ({ username, password } = JSON.parse(raw));
    if (![username, password].every(value => typeof value === 'string' && value.trim() && value.length <= 2048)) return unavailable;
  } catch { return unavailable; }
  const search = createCloudSaverSearch({ username, password,
    request(path, { method, headers, signal, timeout, body }) {
      if (!(method === 'POST' && path === '/api/user/login' ||
        method === 'GET' && /^\/api\/search\?keyword=[\w+%.*-]+$/.test(path))) throw new Error('CloudSaver 请求路径无效');
      return new Promise((resolve, reject) => {
        const req = request({ hostname: 'cloudsaver', port: 8008, path, method, headers, signal, timeout }, resolve);
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('CloudSaver 请求超时')));
        req.end(body);
      });
    } });
  let active = 0, retryAt = 0;
  return async (title, options) => {
    if (active >= 2 || Date.now() < retryAt) return Object.assign([], { reason: 'CloudSaver 搜索繁忙，请稍后重试' });
    active++;
    try {
      const rows = await search(title, options);
      if (rows.reason) retryAt = Date.now() + 15000;
      return rows;
    } finally { active--; }
  };
}

import {extractDouyinVideo} from './extract.js';
import {extractBilibiliVideo} from './bilibili.js';

export function platformForUrl(value) {
  try {
    const u = new URL(value);
    if (u.origin === 'https://www.douyin.com') return 'douyin';
    if (u.origin === 'https://www.bilibili.com' && /^\/video\/BV[A-Za-z0-9]{10}\/?$/.test(u.pathname)) return 'bilibili';
  } catch { /* Unsupported URL. */ }
  return null;
}
export const validVideoId = id => /^(?:\d{15,22}|bili_BV[A-Za-z0-9]{10}_[1-9]\d{0,19})$/.test(id || '');
export const extractorFor = platform => platform === 'bilibili' ? extractBilibiliVideo : extractDouyinVideo;
export const platformLabel = video => video?.platform === 'bilibili' || video?.id?.startsWith('bili_') ? 'B 站' : '抖音';

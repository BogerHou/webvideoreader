import {extractDouyinVideo} from './extract.js';
import {extractBilibiliVideo} from './bilibili.js';
import {extractYoutubeVideo} from './youtube.js';
import {extractXVideo} from './x.js';

export const PLATFORMS = {
  douyin: {
    id: 'douyin',
    label: '抖音',
    extractor: extractDouyinVideo,
    officialHosts: ['www.douyin.com'],
  },
  bilibili: {
    id: 'bilibili',
    label: 'B 站',
    extractor: extractBilibiliVideo,
    officialHosts: ['www.bilibili.com'],
  },
  youtube: {
    id: 'youtube',
    label: 'YouTube',
    extractor: extractYoutubeVideo,
    officialHosts: ['www.youtube.com'],
  },
  x: {
    id: 'x',
    label: 'X',
    extractor: extractXVideo,
    officialHosts: ['x.com', 'twitter.com'],
  },
  xiaohongshu: {
    id: 'xiaohongshu',
    label: '小红书',
    extractor: null,
    officialHosts: ['www.xiaohongshu.com'],
  },
  web: {
    id: 'web',
    label: '网页视频',
    extractor: null,
    officialHosts: [],
  },
};

export function platformForUrl(value) {
  try {
    const u = new URL(value);
    if (u.origin === 'https://www.douyin.com') return 'douyin';
    if (u.origin === 'https://www.bilibili.com') {
      if (/^\/video\/BV[A-Za-z0-9]{10}\/?$/.test(u.pathname)) return 'bilibili';
      if (/^\/video\/av\d+\/?$/.test(u.pathname)) return 'bilibili';
      if (/^\/list\/(?:watchlater|ml\d+|\d+)\/?$/.test(u.pathname)) return 'bilibili';
    }
    if (['https://www.youtube.com', 'https://youtube.com', 'https://m.youtube.com'].includes(u.origin)) {
      if (u.pathname === '/watch' && /^[A-Za-z0-9_-]{11}$/.test(u.searchParams.get('v') || '')) return 'youtube';
      if (/^\/shorts\/[A-Za-z0-9_-]{11}\/?$/.test(u.pathname)) return 'youtube';
    }
    if (['https://x.com', 'https://twitter.com', 'https://www.x.com', 'https://www.twitter.com', 'https://mobile.x.com', 'https://mobile.twitter.com'].includes(u.origin)) {
      if (/^\/(?:[^/]+|i\/web)\/status\/\d{10,22}(?:\/|$)/.test(u.pathname)) return 'x';
    }
  } catch {
    /* Unsupported URL. */
  }
  return null;
}

export const validVideoId = id =>
  /^(?:\d{15,22}|bili_BV[A-Za-z0-9]{10}_[1-9]\d{0,19}|yt_[A-Za-z0-9_-]{11}|x_\d{10,22}|xhs_[A-Za-z0-9]{16,32}|web_[0-9a-f]{16})$/.test(id || '');

export const extractorFor = platform => PLATFORMS[platform]?.extractor || extractDouyinVideo;

export function platformOf(video) {
  if (video?.platform && PLATFORMS[video.platform]) return video.platform;
  const id = video?.id || '';
  if (id.startsWith('bili_')) return 'bilibili';
  if (id.startsWith('yt_')) return 'youtube';
  if (id.startsWith('x_')) return 'x';
  if (id.startsWith('xhs_')) return 'xiaohongshu';
  if (id.startsWith('web_')) return 'web';
  return 'douyin';
}

export const platformLabel = video => PLATFORMS[platformOf(video)]?.label || '抖音';

export function safeVideoUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    const allowedHosts = new Set(['www.douyin.com', 'www.bilibili.com', 'www.youtube.com', 'x.com', 'twitter.com', 'www.xiaohongshu.com']);
    if (!allowedHosts.has(u.hostname)) return '';
    return u.href;
  } catch {
    return '';
  }
}

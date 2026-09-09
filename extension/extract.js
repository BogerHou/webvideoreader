// Serialized into MAIN world by chrome.scripting; keep all dependencies local.
// Read only the selected video's known props. No cookies, comments or page text.
export function extractDouyinVideo() {
  if (location.hostname !== 'www.douyin.com') throw new Error('请先打开抖音视频网页。');
  const active = document.querySelector('[data-e2e="feed-active-video"][data-e2e-vid]');
  const routeId = location.pathname.match(/^\/video\/(\d{15,22})(?:\/|$)/)?.[1];
  const modalId = new URLSearchParams(location.search || '').get('modal_id');
  const wantedId = (/^\d{15,22}$/.test(modalId || '') && modalId) || routeId || active?.getAttribute('data-e2e-vid');
  if (!/^\d{15,22}$/.test(wantedId || '')) throw new Error('当前页面没有可识别的视频，直播和图文暂不支持。');
  const roots = active && active.getAttribute('data-e2e-vid') === wantedId ? [active] : Array.from(document.querySelectorAll('video'));
  let item;
  for (const root of roots) {
    for (let el = root, d = 0; el && d < 10 && !item; el = el.parentElement, d++) {
      const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
      for (let fiber = key && el[key], i = 0; fiber && i < 30 && !item; fiber = fiber.return, i++) {
        for (const name of ['item', 'awemeInfo', 'awemeDetail', 'videoInfo']) {
          const candidate = fiber.memoizedProps?.[name];
          if (candidate && String(candidate.awemeId || candidate.aweme_id) === wantedId && candidate.video) {
            item = candidate; break;
          }
        }
      }
    }
    if (item) break;
  }
  if (!item) throw new Error('当前视频数据尚未加载，或页面结构已变化。请稍后重新读取。');
  const video = item.video;
  const list = value => Array.isArray(value) ? value : [];
  const allowed = value => {
    try { const u = new URL(value); return u.protocol === 'https:' && u.hostname.endsWith('.douyinvod.com') && !u.username && !u.password && (!u.port || u.port === '443'); }
    catch { return false; }
  };
  const sources = values => [...new Set(values.map(u => typeof u === 'string' ? u : u?.src || u?.url).filter(allowed))].slice(0, 4).map(url => ({url}));
  const audioSources = sources(list(video.bitRateAudioList).filter(a => a.mediaType === 'audio')
    .slice().sort((a,b) => (a.bitrate || a.bitRate || 0) - (b.bitrate || b.bitRate || 0)).flatMap(a => list(a.urlList)));
  // Use only playback sources belonging to the exact same item as the audio.
  const playback = [...list(video.bitRateList).slice().sort((a,b) => (a.bitrate || a.bitRate || 0) - (b.bitrate || b.bitRate || 0)).map(a => a.playAddr), video.playAddr];
  const videoSources = sources(playback.flatMap(a => Array.isArray(a) ? a : list(a?.urlList)));
  const chapter = item.chapterInfo || {};
  return {
    id: wantedId, platform: 'douyin', url: `https://www.douyin.com/video/${wantedId}`,
    title: String(item.desc || item.itemTitle || '抖音视频'),
    author: String(item.authorInfo?.nickname || item.author?.nickname || ''),
    duration: Number(video.duration || 0) / 1000,
    audioSources, videoSources,
    nativeSummary: String(chapter.chapterAbstract || ''),
    chapters: list(chapter.list).map(c => ({start: Number(c.timestamp || 0) / 1000, title: String(c.desc || ''), detail: String(c.detail || '')})),
    extractedAt: new Date().toISOString(), source: 'douyin-page-video-props'
  };
}

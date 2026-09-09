// Runs in the page's MAIN world. Only read the selected video's known props;
// never read cookies, account state, comments, or the whole-page innerText.
export function extractDouyinVideo() {
  if (location.hostname !== 'www.douyin.com') throw new Error('请先打开抖音视频网页。');
  const active = document.querySelector('[data-e2e="feed-active-video"][data-e2e-vid]');
  const routeId = location.pathname.match(/^\/video\/(\d+)/)?.[1];
  const wantedId = active?.getAttribute('data-e2e-vid') || routeId;
  if (!wantedId) throw new Error('当前页面没有可识别的视频，请先停留在一条视频上。');
  const roots = active ? [active] : Array.from(document.querySelectorAll('video'));
  let item;
  for (const root of roots) {
    for (let el = root, d = 0; el && d < 8 && !item; el = el.parentElement, d++) {
      const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
      for (let fiber = key && el[key], i = 0; fiber && i < 25 && !item; fiber = fiber.return, i++) {
        const props = fiber.memoizedProps;
        for (const name of ['item', 'awemeInfo', 'awemeDetail', 'videoInfo']) {
          const candidate = props?.[name];
          if (candidate && String(candidate.awemeId || candidate.aweme_id) === wantedId && candidate.video) {
            item = candidate;
            break;
          }
        }
      }
    }
    if (item) break;
  }
  if (!item) throw new Error('视频数据尚未加载，或抖音页面结构已变化。请稍后重新读取。');
  const video = item.video;
  const allowMedia = url => {
    try {
      const u = new URL(url);
      return u.protocol === 'https:' && (u.hostname.endsWith('.douyinvod.com') || u.hostname === 'www.douyin.com');
    } catch { return false; }
  };
  const audioSources = (video.bitRateAudioList || [])
    .filter(a => a.mediaType === 'audio')
    .sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0))
    .flatMap(a => (a.urlList || []).map(u => ({url: typeof u === 'string' ? u : u.src, size: a.size || 0})))
    .filter(a => allowMedia(a.url) && new URL(a.url).hostname !== 'www.douyin.com')
    .slice(0, 4);
  const chapter = item.chapterInfo || {};
  return {
    id: wantedId,
    url: `https://www.douyin.com/video/${wantedId}`,
    title: String(item.desc || item.itemTitle || '抖音视频'),
    author: String(item.authorInfo?.nickname || item.author?.nickname || ''),
    duration: Number(video.duration || 0) / 1000,
    audioSources,
    nativeSummary: String(chapter.chapterAbstract || ''),
    chapters: (chapter.list || []).map(c => ({start: Number(c.timestamp || 0) / 1000, title: String(c.desc || ''), detail: String(c.detail || '')})),
    extractedAt: new Date().toISOString(),
    source: 'douyin-page-video-props'
  };
}

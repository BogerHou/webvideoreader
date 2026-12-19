// Serialized into MAIN world by chrome.scripting; keep all dependencies local.
// Read only the selected video's known props. No cookies, comments or page text.
export function extractDouyinVideo(includeMedia = true, safe = false) {
  try {
    if (location.hostname !== 'www.douyin.com') throw new Error('请先打开抖音视频网页。');
    const routeId = location.pathname.match(/^\/video\/(\d{15,22})(?:\/|$)/)?.[1];
    const modalId = new URLSearchParams(location.search || '').get('modal_id');
    const activeById = routeId || modalId ? document.querySelector(`[data-e2e="feed-active-video"][data-e2e-vid="${modalId || routeId}"]`) : null;
    const active = activeById || document.querySelector('[data-e2e="feed-active-video"][data-e2e-vid]');
    const wantedId = (/^\d{15,22}$/.test(modalId || '') && modalId) || routeId || active?.getAttribute('data-e2e-vid');
    if (!/^\d{15,22}$/.test(wantedId || '')) throw new Error('当前页面没有可识别的视频，直播和图文暂不支持。');
    const roots = active && active.getAttribute('data-e2e-vid') === wantedId ? [active] : Array.from(document.querySelectorAll('video'));
    let item;
    for (const root of roots) {
      for (let el = root, d = 0; el && d < 10 && !item; el = el.parentElement, d++) {
        const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
        for (let fiber = key && el[key], i = 0; fiber && i < 36 && !item; fiber = fiber.return, i++) {
          for (const name of ['item', 'awemeInfo', 'awemeDetail', 'videoInfo']) {
            const candidate = fiber.memoizedProps?.[name];
            if (candidate && String(candidate.awemeId || candidate.aweme_id) === wantedId && candidate.video) {
              item = candidate;
              break;
            }
          }
        }
      }
      if (item) break;
    }
    if (!item) throw new Error('当前视频数据尚未加载，或页面结构已变化。请稍后重新读取。');
    if (item.awemeType === 68 || item.aweme_type === 68 || (Array.isArray(item.images) && item.images.length > 0)) {
      throw new Error('当前内容为图文笔记，直播和图文暂不支持。');
    }
    const video = item.video;
    const list = value => (Array.isArray(value) ? value : []);
    let audioSources = [];
    let videoSources = [];
    let bestVideoSources = [];
    if (includeMedia) {
      const allowed = value => {
        try {
          const u = new URL(value);
          return u.protocol === 'https:' && u.hostname.endsWith('.douyinvod.com') && !u.username && !u.password && (!u.port || u.port === '443');
        } catch {
          return false;
        }
      };
      // Prefer standard CDN nodes over -prime nodes that can return HTTP 403.
      const rankPrime = url => (new URL(url).hostname.includes('-prime.') ? 1 : 0);
      const sources = values =>
        [...new Set(values.map(u => (typeof u === 'string' ? u : u?.src || u?.url)).filter(allowed))]
          .sort((a, b) => rankPrime(a) - rankPrime(b))
          .slice(0, 4)
          .map(url => ({url}));
      const audioRaw = list(video.bitRateAudioList).length ? list(video.bitRateAudioList) : list(video.bit_rate_audio);
      audioSources = sources(
        audioRaw
          .filter(a => (a.mediaType || a.media_type) === 'audio')
          .slice()
          .sort((a, b) => (a.bitrate || a.bitRate || Number.MAX_SAFE_INTEGER) - (b.bitrate || b.bitRate || Number.MAX_SAFE_INTEGER))
          .flatMap(a => list(a.urlList || a.url_list))
      );
      const bitRates = list(video.bitRateList).length ? list(video.bitRateList) : list(video.bit_rate);
      const playback = [
        ...bitRates
          .slice()
          .sort((a, b) => (a.bitrate || a.bitRate || Number.MAX_SAFE_INTEGER) - (b.bitrate || b.bitRate || Number.MAX_SAFE_INTEGER))
          .map(a => a.playAddr || a.play_addr),
        video.playAddr || video.play_addr,
      ];
      videoSources = sources(playback.flatMap(a => (Array.isArray(a) ? a : list(a?.urlList || a?.url_list))));
      const bestPlayback = [
        ...bitRates
          .slice()
          .sort((a, b) => Number(b.bitrate || b.bitRate || 0) - Number(a.bitrate || a.bitRate || 0))
          .map(a => a.playAddr || a.play_addr),
        video.playAddr || video.play_addr,
      ];
      bestVideoSources = sources(bestPlayback.flatMap(a => (Array.isArray(a) ? a : list(a?.urlList || a?.url_list))));
    }
    const chapter = item.chapterInfo || item.chapter_info || {};
    return {
      id: wantedId,
      platform: 'douyin',
      url: `https://www.douyin.com/video/${wantedId}`,
      title: String(item.desc || item.itemTitle || '抖音视频'),
      author: String(item.authorInfo?.nickname || item.author?.nickname || ''),
      duration: Number(video.duration || item.duration || 0) / 1000,
      audioSources,
      videoSources,
      bestVideoSources,
      nativeSummary: String(chapter.chapterAbstract || chapter.chapter_abstract || ''),
      chapters: list(chapter.list).map(c => ({
        start: Number(c.timestamp || 0) / 1000,
        title: String(c.desc || ''),
        detail: String(c.detail || ''),
      })),
      extractedAt: new Date().toISOString(),
      source: 'douyin-page-video-props',
    };
  } catch (err) {
    if (safe) return {__extractError: err?.message || '抖音视频识别失败。'};
    throw err;
  }
}

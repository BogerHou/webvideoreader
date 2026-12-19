// Serialized into MAIN world by chrome.scripting; keep all dependencies local.
export function extractXVideo(includeMedia = false, safe = false) {
  try {
    const route = new URL(location.href);
    const allowedHosts = ['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com', 'mobile.x.com', 'mobile.twitter.com'];
    if (route.protocol !== 'https:' || !allowedHosts.includes(route.hostname)) {
      throw new Error('请先打开 X 视频帖子页面。');
    }
    let user = '';
    let statusId = '';
    const userMatch = route.pathname.match(/^\/([^/]+)\/status\/(\d{10,22})(?:\/|$)/);
    const iMatch = route.pathname.match(/^\/i\/(?:web\/)?status\/(\d{10,22})(?:\/|$)/);
    if (iMatch) {
      statusId = iMatch[1];
    } else if (userMatch) {
      user = userMatch[1];
      statusId = userMatch[2];
    }
    if (!statusId) {
      throw new Error('请打开 X 帖子详情页（含 /status/ 链接）后再识别或下载视频。');
    }
    const canonicalUrl = user && user !== 'i'
      ? `https://x.com/${user}/status/${statusId}`
      : `https://x.com/i/status/${statusId}`;

    const tweetText = document.querySelector('article [data-testid="tweetText"]')?.textContent?.trim();
    const fallbackTitle = String(document.title || '')
      .replace(/\s*\/\s*X\s*$/i, '')
      .replace(/\s+on X:\s*/i, '：')
      .trim();
    const title = tweetText || fallbackTitle || 'X 视频';

    let author = user && user !== 'i' ? `@${user}` : '';
    if (!author) {
      const userLink = document.querySelector('article [data-testid="User-Name"] a[href^="/"]');
      const hrefUser = userLink?.getAttribute('href')?.match(/^\/([^/?#]+)$/)?.[1];
      if (hrefUser && hrefUser !== 'i') author = `@${hrefUser}`;
    }

    const videoEl = document.querySelector('article video, video');
    const duration = videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0
      ? Math.round(videoEl.duration)
      : 0;

    return {
      id: `x_${statusId}`,
      platform: 'x',
      statusId,
      url: canonicalUrl,
      title,
      author,
      duration,
      audioSources: [],
      videoSources: [],
      subtitles: [],
      needsUrlProbe: !(duration > 0),
      nativeSummary: '',
      chapters: [],
      extractedAt: new Date().toISOString(),
      source: 'x-page',
    };
  } catch (err) {
    if (safe) return {__extractError: err?.message || 'X 视频识别失败。'};
    throw err;
  }
}

// Serialized into MAIN world by chrome.scripting; keep all dependencies local.
export async function extractYoutubeVideo(includeSubtitles = false, safe = false) {
  try {
    const route = new URL(location.href);
    const allowedHosts = ['www.youtube.com', 'youtube.com', 'm.youtube.com'];
    if (route.protocol !== 'https:' || !allowedHosts.includes(route.hostname)) {
      throw new Error('请打开 YouTube 视频页面。');
    }
    let videoId = '';
    if (route.pathname === '/watch') {
      videoId = route.searchParams.get('v') || '';
    } else {
      videoId = route.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})(?:\/|$)/)?.[1] || '';
    }
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      throw new Error('当前页面不是可识别的 YouTube 视频。');
    }

    const player = window.ytInitialPlayerResponse;
    const details = player?.videoDetails;
    const matchedDetails = details && details.videoId === videoId ? details : null;

    if (matchedDetails?.isLiveContent && matchedDetails?.isLive) {
      throw new Error('YouTube 直播暂不支持。');
    }

    const domTitle =
      document.querySelector('h1.ytd-watch-metadata yt-formatted-string, h1.ytd-watch-metadata')?.textContent?.trim() ||
      document.title.replace(/\s*-\s*YouTube\s*$/, '').trim();
    const domAuthor =
      document.querySelector('#owner #channel-name a, ytd-channel-name a')?.textContent?.trim() || '';
    const videoEl = document.querySelector('video');
    const domDuration = videoEl && Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? Math.round(videoEl.duration) : 0;

    const title = String(matchedDetails?.title || domTitle || 'YouTube 视频');
    const author = String(matchedDetails?.author || domAuthor || '');
    const duration = Number(matchedDetails?.lengthSeconds || domDuration || 0);

    let subtitles = [];
    if (includeSubtitles && matchedDetails) {
      const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (Array.isArray(tracks) && tracks.length) {
        const langScore = track => {
          const code = String(track.languageCode || '').toLowerCase();
          const isAsr = track.kind === 'asr' ? 1 : 0;
          const langRank = ['zh-hans', 'zh-cn', 'zh', 'zh-hant', 'en', 'en-us', 'en-gb'].findIndex(l => code.startsWith(l));
          return [isAsr, langRank === -1 ? 99 : langRank];
        };
        const sorted = tracks.slice().sort((a, b) => {
          const sa = langScore(a);
          const sb = langScore(b);
          return sa[0] - sb[0] || sa[1] - sb[1];
        });
        const chosen = sorted[0];
        if (chosen?.baseUrl) {
          try {
            const subUrl = new URL(chosen.baseUrl);
            if (subUrl.protocol === 'https:' && subUrl.hostname.endsWith('.youtube.com')) {
              subUrl.searchParams.set('fmt', 'json3');
              const resp = await fetch(subUrl.toString());
              if (resp.ok) {
                const json3 = await resp.json();
                if (Array.isArray(json3?.events)) {
                  subtitles = json3.events
                    .map(ev => {
                      const text = Array.isArray(ev?.segs) ? ev.segs.map(s => s?.utf8 || '').join('') : '';
                      const clean = text.replace(/\s+/g, ' ').trim();
                      if (!clean) return null;
                      const start = Number(ev.tStartMs || 0) / 1000;
                      const dur = Number(ev.dDurationMs || 0) / 1000;
                      return {start, end: start + Math.max(0, dur), text: clean};
                    })
                    .filter(Boolean);
                }
              }
            }
          } catch {
            /* Fall back to backend yt-dlp subtitle/audio fetch. */
          }
        }
      }
    }

    return {
      id: `yt_${videoId}`,
      platform: 'youtube',
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title,
      author,
      duration,
      audioSources: [],
      videoSources: [],
      subtitles,
      needsUrlProbe: !(duration > 0),
      nativeSummary: '',
      chapters: [],
      extractedAt: new Date().toISOString(),
      source: 'youtube-page',
    };
  } catch (err) {
    if (safe) return {__extractError: err?.message || 'YouTube 视频识别失败。'};
    throw err;
  }
}

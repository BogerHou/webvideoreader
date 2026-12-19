// Serialized into MAIN world. Metadata follows the current route; media is read
// only in a fresh, exact-part detail document created by the extension worker.
export function extractBilibiliVideo(includeMedia = false, safe = false) {
  try {
    const route = new URL(location.href);
    let bvid = route.pathname.match(/^\/video\/(BV[A-Za-z0-9]{10})\/?$/)?.[1];
    const isAvRoute = /^\/video\/av\d+\/?$/.test(route.pathname);
    const isListRoute = /^\/list\/(?:watchlater|ml\d+|\d+)\/?$/.test(route.pathname);
    if (route.origin !== 'https://www.bilibili.com' || (!bvid && !isAvRoute && !isListRoute)) {
      throw new Error('请打开 B 站普通视频页。番剧、直播和课堂暂不支持。');
    }
    const state = window.__INITIAL_STATE__;
    const video = state?.videoData;
    if (!bvid) {
      bvid = route.searchParams.get('bvid') || state?.bvid || video?.bvid || '';
    }
    if (!/^BV[A-Za-z0-9]{10}$/.test(bvid || '') || state?.bvid !== bvid || video?.bvid !== bvid) {
      throw new Error('B 站视频正在切换，请稍候。');
    }
    const part = Number(route.searchParams.get('p') || 1);
    if (!Number.isInteger(part) || part < 1) throw new Error('分 P 编号无效。');
    const pages = Array.isArray(video.pages) ? video.pages : [];
    const page = pages.find(p => Number(p.page) === part);
    const cid = String(page?.cid || '');
    const statePart = Number(state.p || 1);
    if (!/^[1-9]\d{0,19}$/.test(cid) || String(state.cid) !== cid || statePart !== part) {
      throw new Error('当前分 P 还在加载，侧栏会自动更新。');
    }
    const baseTitle = String(video.title || page.part || 'B 站视频');
    const partName = String(page.part || '');
    const title = pages.length > 1 ? `${baseTitle} · P${part}${partName ? ' ' + partName : ''}` : baseTitle;
    let audioSources = [];
    let videoSources = [];
    let bestAudioSources = [];
    let dashVideoSources = [];
    let mediaError = '';
    const rights = video.rights || {};
    if (rights.is_stein_gate) mediaError = '互动视频暂不支持，避免把不同剧情分支混在一起。';
    if (rights.pay || rights.ugc_pay || rights.arc_pay || video.is_upower_exclusive || video.is_upower_preview) {
      mediaError = '付费或专属视频暂不支持。请选择普通视频。';
    }
    const duration = Number(page.duration);
    if (includeMedia && !mediaError) {
      const navigation = performance.getEntriesByType('navigation')[0];
      const original = navigation && new URL(navigation.name);
      if (
        !original ||
        original.origin !== route.origin ||
        original.pathname.match(/^\/video\/(BV[A-Za-z0-9]{10})\/?$/)?.[1] !== bvid ||
        Number(original.searchParams.get('p') || 1) !== part
      ) {
        throw new Error('播放源可能属于切换前的视频，请重新生成。');
      }
      const play = window.__playinfo__;
      const data = play?.data;
      if (play?.code !== 0 || !data) {
        mediaError = 'B 站还未提供可用音轨。请确认原视频可以播放后重试。';
      } else if (
        data.is_preview ||
        data.isPreview ||
        data.drm_tech_type ||
        !Number.isFinite(duration) ||
        duration <= 0 ||
        !(Number(data.timelength) > 0) ||
        Math.abs(Number(data.timelength) / 1000 - duration) > Math.max(5, duration * 0.02)
      ) {
        mediaError = '当前播放源不是完整的这一 P，未提交转写。请在 B 站确认登录和完整播放状态后重试。';
      } else {
        const allowed = value => {
          try {
            const u = new URL(value);
            return (
              u.protocol === 'https:' &&
              ['.bilivideo.com', '.bilivideo.cn', '.akamaized.net'].some(h => u.hostname.endsWith(h)) &&
              !u.username &&
              !u.password &&
              (!u.port || u.port === '443')
            );
          } catch {
            return false;
          }
        };
        const urls = a => {
          const backups = Array.isArray(a.backupUrl) ? a.backupUrl : Array.isArray(a.backup_url) ? a.backup_url : [];
          return [a.baseUrl || a.base_url || a.url, ...backups];
        };
        const sources = values =>
          [...new Set(values.filter(allowed))]
            // Prefer the regular upstream CDN over peer CDN addresses.
            .sort((a, b) => Number(new URL(b).hostname.endsWith('.bilivideo.com')) - Number(new URL(a).hostname.endsWith('.bilivideo.com')))
            .slice(0, 4)
            .map(url => ({url}));
        const audio = (Array.isArray(data.dash?.audio) ? data.dash.audio : [])
          .filter(a => !a.codecs || String(a.codecs).toLowerCase().startsWith('mp4a'))
          .sort((a, b) => (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0));
        // Backups must belong to one rendition of this audio, never another P.
        for (const track of audio) {
          audioSources = sources(urls(track));
          if (audioSources.length) break;
        }
        const bestAudio = audio.slice().sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0));
        for (const track of bestAudio) {
          bestAudioSources = sources(urls(track));
          if (bestAudioSources.length) break;
        }
        const codecRank = v => {
          const c = String(v?.codecs || '').toLowerCase();
          if (c.startsWith('avc1')) return 0;
          if (c.startsWith('hev1') || c.startsWith('hvc1')) return 1;
          return 2;
        };
        const dashVideos = (Array.isArray(data.dash?.video) ? data.dash.video : [])
          .filter(v => !(Number(v?.height) > 2160))
          .slice()
          .sort((a, b) => {
            const cr = codecRank(a) - codecRank(b);
            if (cr !== 0) return cr;
            const hr = (Number(b?.height) || 0) - (Number(a?.height) || 0);
            if (hr !== 0) return hr;
            return (Number(b?.bandwidth) || 0) - (Number(a?.bandwidth) || 0);
          });
        for (const track of dashVideos) {
          dashVideoSources = sources(urls(track));
          if (dashVideoSources.length) break;
        }
        if (!audioSources.length && Array.isArray(data.durl) && data.durl.length === 1) {
          videoSources = sources(urls(data.durl[0]));
        }
        if (!audioSources.length && !videoSources.length) {
          mediaError = '未找到完整的可用音轨。分段播放源和受保护的媒体暂不支持。';
        }
      }
    }
    return {
      id: `bili_${bvid}_${cid}`,
      platform: 'bilibili',
      bvid,
      cid,
      part,
      partTitle: partName,
      partCount: pages.length,
      url: `https://www.bilibili.com/video/${bvid}/?p=${part}`,
      title,
      author: String(video.owner?.name || ''),
      duration: Number.isFinite(duration) ? duration : 0,
      audioSources,
      videoSources,
      bestAudioSources,
      dashVideoSources,
      mediaError,
      nativeSummary: '',
      chapters: [],
      extractedAt: new Date().toISOString(),
      source: 'bilibili-current-part',
    };
  } catch (err) {
    if (safe) return {__extractError: err?.message || 'B 站视频识别失败。'};
    throw err;
  }
}

export async function fetchBilibiliSubtitles(bvid, cid) {
  try {
    if (!/^BV[A-Za-z0-9]{10}$/.test(bvid || '') || !/^[1-9]\d{0,19}$/.test(String(cid || ''))) {
      return {subtitles: []};
    }
    const resp = await fetch(`https://api.bilibili.com/x/player/wbi/v2?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}`, {
      credentials: 'include',
    });
    if (!resp.ok) return {subtitles: []};
    const payload = await resp.json();
    const list = payload?.data?.subtitle?.subtitles;
    if (!Array.isArray(list) || !list.length) return {subtitles: []};
    const rank = sub => {
      const lan = String(sub?.lan || '').toLowerCase();
      const idx = ['zh-cn', 'zh-hans', 'ai-zh', 'zh-hant', 'en-us', 'en'].findIndex(k => lan.startsWith(k));
      const isAi = lan.startsWith('ai-') ? 1 : 0;
      return [isAi, idx === -1 ? 99 : idx];
    };
    const best = list.slice().sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      return ra[0] - rb[0] || ra[1] - rb[1];
    })[0];
    const rawUrl = String(best?.subtitle_url || '');
    if (!rawUrl) return {subtitles: []};
    const fullUrl = rawUrl.startsWith('//') ? 'https:' + rawUrl : rawUrl.replace(/^http:\/\//, 'https://');
    const parsedUrl = new URL(fullUrl);
    if (parsedUrl.protocol !== 'https:' || !['.hdslb.com', '.bilivideo.com', '.bilibili.com'].some(h => parsedUrl.hostname.endsWith(h))) {
      return {subtitles: []};
    }
    const subResp = await fetch(parsedUrl.toString());
    if (!subResp.ok) return {subtitles: []};
    const subJson = await subResp.json();
    const body = Array.isArray(subJson?.body) ? subJson.body : [];
    const subtitles = body
      .map(item => ({
        start: Number(item?.from || 0),
        end: Number(item?.to || item?.from || 0),
        text: String(item?.content || '').replace(/\s+/g, ' ').trim(),
      }))
      .filter(s => s.text);
    return {subtitles};
  } catch {
    return {subtitles: []};
  }
}

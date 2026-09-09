// Serialized into MAIN world. Metadata follows the current route; media is read
// only in a fresh, exact-part detail document created by the extension worker.
export function extractBilibiliVideo(includeMedia = false) {
  const route = new URL(location.href);
  const bvid = route.pathname.match(/^\/video\/(BV[A-Za-z0-9]{10})\/?$/)?.[1];
  if (route.origin !== 'https://www.bilibili.com' || !bvid) {
    throw new Error('请打开 B 站普通视频页。番剧、直播和课堂暂不支持。');
  }
  const part = Number(route.searchParams.get('p') || 1);
  if (!Number.isInteger(part) || part < 1) throw new Error('分 P 编号无效。');
  const state = window.__INITIAL_STATE__;
  const video = state?.videoData;
  if (state?.bvid !== bvid || video?.bvid !== bvid) throw new Error('B 站视频正在切换，请稍候。');
  const pages = Array.isArray(video.pages) ? video.pages : [];
  const page = pages.find(p => Number(p.page) === part);
  const cid = String(page?.cid || '');
  if (!/^[1-9]\d{0,19}$/.test(cid) || String(state.cid) !== cid || Number(state.p) !== part) {
    throw new Error('当前分 P 还在加载，侧栏会自动更新。');
  }
  const title = pages.length > 1 ? `${video.title} · P${part} ${page.part}` : String(video.title || page.part || 'B 站视频');
  let audioSources = [], videoSources = [], mediaError = '';
  const rights = video.rights || {};
  if (rights.is_stein_gate) mediaError = '互动视频暂不支持，避免把不同剧情分支混在一起。';
  if (rights.pay || rights.ugc_pay || rights.arc_pay || video.is_upower_exclusive || video.is_upower_preview) {
    mediaError = '付费或专属视频暂不支持。请选择普通视频。';
  }
  if (includeMedia && !mediaError) {
    const navigation = performance.getEntriesByType('navigation')[0];
    const original = navigation && new URL(navigation.name);
    if (!original || original.origin !== route.origin || original.pathname.match(/^\/video\/(BV[A-Za-z0-9]{10})\/?$/)?.[1] !== bvid || Number(original.searchParams.get('p') || 1) !== part) {
      throw new Error('播放源可能属于切换前的视频，请重新生成。');
    }
    const play = window.__playinfo__;
    const data = play?.data;
    const duration = Number(page.duration);
    if (play?.code !== 0 || !data) mediaError = 'B 站还未提供可用音轨。请确认原视频可以播放后重试。';
    else if (data.is_preview || data.isPreview || data.drm_tech_type || Math.abs(Number(data.timelength) / 1000 - duration) > 3 || !(Number(data.timelength) > 0)) {
      mediaError = '当前播放源不是完整的这一 P，未提交转写。请在 B 站确认登录和完整播放状态后重试。';
    } else {
      const allowed = value => {
        try { const u = new URL(value); return u.protocol === 'https:' && ['.bilivideo.com', '.bilivideo.cn'].some(h => u.hostname.endsWith(h)) && !u.username && !u.password && (!u.port || u.port === '443'); }
        catch { return false; }
      };
      const urls = a => [a.baseUrl || a.base_url || a.url, ...(a.backupUrl || a.backup_url || [])];
      const sources = values => [...new Set(values.filter(allowed))]
        // Prefer the regular upstream CDN over peer CDN addresses.
        .sort((a,b) => Number(new URL(b).hostname.endsWith('.bilivideo.com')) - Number(new URL(a).hostname.endsWith('.bilivideo.com')))
        .slice(0,4).map(url => ({url}));
      const audio = (Array.isArray(data.dash?.audio) ? data.dash.audio : []).filter(a => !a.codecs || a.codecs.startsWith('mp4a')).sort((a,b) => a.bandwidth - b.bandwidth);
      // Backups must belong to one rendition of this audio, never another P.
      for (const track of audio) { audioSources = sources(urls(track)); if (audioSources.length) break; }
      if (!audioSources.length && Array.isArray(data.durl) && data.durl.length === 1) videoSources = sources(urls(data.durl[0]));
      if (!audioSources.length && !videoSources.length) mediaError = '未找到完整的可用音轨。分段播放源和受保护的媒体暂不支持。';
    }
  }
  return {id:`bili_${bvid}_${cid}`, platform:'bilibili', bvid, cid, part, partTitle:String(page.part || ''), partCount:pages.length,
    url:`https://www.bilibili.com/video/${bvid}/?p=${part}`, title, author:String(video.owner?.name || ''), duration:Number(page.duration),
    audioSources, videoSources, mediaError, nativeSummary:'', chapters:[], extractedAt:new Date().toISOString(), source:'bilibili-current-part'};
}

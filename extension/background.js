import {platformForUrl, validVideoId, extractorFor} from './platforms.js';
import {fetchBilibiliSubtitles} from './bilibili.js';
import {ensureLocalService, callNative, trustedPanel} from './connection.js';

const pending = new Map();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const TEMP_TABS_KEY = 'wvrTempTabIds';
const READER_WINDOW_KEY = 'wvrReaderWindowId';

async function openReaderWindow(api, message) {
  const jobId = message?.jobId;
  if (!validVideoId(jobId)) {
    throw new Error('无效的视频编号，无法打开大屏阅读。');
  }
  const view = ['split', 'summary', 'transcript'].includes(message?.view) ? message.view : 'split';
  const params = new URLSearchParams({id: jobId, view});
  if (Number.isInteger(message?.tabId)) params.set('tabId', String(message.tabId));
  const url = api.runtime.getURL('reader-view.html?' + params.toString());

  const session = api.storage?.session;
  if (session && api.windows?.get) {
    try {
      const stored = await session.get(READER_WINDOW_KEY);
      const existingId = stored?.[READER_WINDOW_KEY];
      if (Number.isInteger(existingId)) {
        const win = await api.windows.get(existingId, {populate: true}).catch(() => null);
        const firstTab = win?.tabs?.[0];
        if (win && Number.isInteger(firstTab?.id)) {
          await api.tabs.update(firstTab.id, {url});
          await api.windows.update(existingId, {focused: true});
          return {ok: true, windowId: existingId};
        }
      }
    } catch {
      /* Fall through to creating a new popup window. */
    }
  }
  if (!api.windows?.create) {
    throw new Error('当前浏览器环境不支持打开大屏弹窗。');
  }
  const created = await api.windows.create({url, type: 'popup', width: 1180, height: 840});
  if (session && Number.isInteger(created?.id)) {
    await session.set({[READER_WINDOW_KEY]: created.id}).catch(() => {});
  }
  return {ok: true, windowId: created?.id};
}

async function trackTempTab(api, tabId, add) {
  const session = api.storage?.session;
  if (!session) return;
  try {
    const data = await session.get(TEMP_TABS_KEY);
    const ids = new Set(Array.isArray(data?.[TEMP_TABS_KEY]) ? data[TEMP_TABS_KEY] : []);
    if (add) ids.add(tabId);
    else ids.delete(tabId);
    await session.set({[TEMP_TABS_KEY]: [...ids]});
  } catch {
    /* Ignore session storage errors in constrained environments. */
  }
}

async function cleanupOrphanTempTabs(api) {
  const session = api.storage?.session;
  if (!session || !api.tabs?.remove) return;
  try {
    const data = await session.get(TEMP_TABS_KEY);
    const ids = Array.isArray(data?.[TEMP_TABS_KEY]) ? data[TEMP_TABS_KEY] : [];
    for (const id of ids) {
      await api.tabs.remove(id).catch(() => {});
    }
    if (ids.length) await session.set({[TEMP_TABS_KEY]: []});
  } catch {
    /* Ignore cleanup errors on startup. */
  }
}

async function readVideo(api, tabId, platform, includeMedia = false, safe = false) {
  const args = safe ? [includeMedia, true] : [includeMedia];
  const results = await api.scripting.executeScript({
    target: {tabId},
    world: 'MAIN',
    func: extractorFor(platform),
    args,
  });
  const res = results[0]?.result;
  if (res?.__extractError) {
    throw new Error(res.__extractError);
  }
  return res;
}

function buildDetailUrl(video, expectedPlatform) {
  const platform = video.platform || expectedPlatform || 'douyin';
  if (expectedPlatform && platform !== expectedPlatform) {
    throw new Error('视频平台与当前标签页不一致，已拒绝打开详情页。');
  }
  if (platform === 'bilibili') {
    if (!/^BV[A-Za-z0-9]{10}$/.test(video.bvid || '') || !Number.isInteger(video.part) || video.part < 1 || video.part > 10000) {
      throw new Error('B 站视频编号或分 P 无效，已拒绝提交。');
    }
    return `https://www.bilibili.com/video/${video.bvid}/?p=${video.part}`;
  }
  if (platform === 'douyin') {
    if (!/^\d{15,22}$/.test(video.id || '')) {
      throw new Error('抖音视频编号无效，已拒绝提交。');
    }
    return `https://www.douyin.com/video/${video.id}`;
  }
  throw new Error('当前平台不支持后台详情页提取。');
}

async function detailVideo(api, video, expectedPlatform, timing, safe = false) {
  const {id} = video;
  const platform = video.platform || expectedPlatform || 'douyin';
  const url = buildDetailUrl(video, expectedPlatform);
  let temporary;
  let lastTransientError = '';
  try {
    temporary = await api.tabs.create({url, active: false});
    await trackTempTab(api, temporary.id, true);
    await api.tabs.update(temporary.id, {muted: true});
    const deadline = timing.now() + timing.timeoutMs;
    while (timing.now() < deadline) {
      let result;
      try {
        result = await readVideo(api, temporary.id, platform, true, safe);
      } catch (err) {
        const msg = String(err?.message || '');
        if (/No tab with id|Cannot access contents|permission/i.test(msg)) {
          throw new Error('无法读取后台详情页，请检查扩展站点权限或不要手动关闭临时标签页。');
        }
        lastTransientError = msg;
      }
      if (result) {
        if (result.id !== id) throw new Error('详情页视频编号不一致，已拒绝提交。');
        if (result.mediaError) {
          // __playinfo__ may not be hydrated on initial SSR tick; keep waiting until deadline unless fatal.
          if (/还未提供可用音轨/.test(result.mediaError) && timing.now() + 500 < deadline) {
            lastTransientError = result.mediaError;
          } else {
            throw new Error(result.mediaError);
          }
        } else if (result.audioSources?.length || result.videoSources?.length) {
          return result;
        }
      }
      await timing.sleep(500);
    }
    throw new Error(lastTransientError || '当前视频详情加载未完成，请稍后重试。');
  } finally {
    // Only close the tab created here. Never navigate or close the user's feed.
    if (temporary?.id !== undefined) {
      await api.tabs.remove(temporary.id).catch(() => {});
      await trackTempTab(api, temporary.id, false);
    }
  }
}

export function startTranscription(api, input, fetcher = globalThis.fetch, timing = {}) {
  if (!Number.isInteger(input?.sourceTabId) || !validVideoId(input?.id)) {
    return Promise.reject(new Error('当前视频编号或标签页无效，请重新读取。'));
  }
  const key = `${input.sourceTabId}:${input.id}`;
  if (pending.has(key)) return pending.get(key);
  const safe = input?.preferSubtitles === true;
  const language = typeof input?.language === 'string' ? input.language : 'auto';
  const task = (async () => {
    const {readerToken} = await api.storage.local.get('readerToken');
    if (!readerToken) throw new Error('请先在设置中保存本机连接码或连接本机服务。');
    const sourceTab = await api.tabs.get(input.sourceTabId);
    const page = new URL(sourceTab.url || 'about:blank');
    const platform = platformForUrl(page.href);
    if (!platform) throw new Error('请切回抖音、B 站或 YouTube 普通视频标签页，再重新读取。');
    const current = await readVideo(api, input.sourceTabId, platform, platform === 'youtube', safe);
    if (!current || current.id !== input.id) throw new Error('页面已切换视频，请先读取新视频。');
    if (current.mediaError) throw new Error(current.mediaError);

    let payload;
    if (platform === 'youtube') {
      if (current.subtitles?.length) {
        payload = {video: {...current, language}};
      } else {
        payload = {
          url: current.url,
          id: current.id,
          platform: 'youtube',
          title: current.title,
          author: current.author,
          duration: current.duration,
          language,
        };
      }
    } else if (platform === 'bilibili' && safe) {
      let subtitles = [];
      try {
        const subRes = await api.scripting.executeScript({
          target: {tabId: input.sourceTabId},
          world: 'MAIN',
          func: fetchBilibiliSubtitles,
          args: [current.bvid, current.cid],
        });
        subtitles = subRes?.[0]?.result?.subtitles || [];
      } catch {
        subtitles = [];
      }
      if (subtitles.length > 0) {
        payload = {video: {...current, subtitles, language}};
      } else {
        const media = await detailVideo(api, current, platform, {
          now: timing.now || Date.now,
          sleep: timing.sleep || wait,
          timeoutMs: timing.timeoutMs ?? 20000,
        }, safe);
        payload = {video: {...media, language}};
      }
    } else {
      const normalizedPath = page.pathname.replace(/\/+$/, '');
      const hasDirectMedia = Boolean(current.audioSources?.length || current.videoSources?.length);
      const canUseDirect = platform === 'douyin' && normalizedPath === `/video/${input.id}` && hasDirectMedia;
      const media = canUseDirect
        ? current
        : await detailVideo(api, current, platform, {
            now: timing.now || Date.now,
            sleep: timing.sleep || wait,
            timeoutMs: timing.timeoutMs ?? 20000,
          }, safe);
      payload = {video: {...media, language}};
    }

    // The service worker submits the task so closing the panel never cancels a started job.
    let response;
    try {
      response = await fetcher('http://127.0.0.1:8765/api/jobs', {
        method: 'POST',
        signal: AbortSignal.timeout(25000),
        headers: {'Content-Type': 'application/json', 'X-Douyin-Reader-Token': readerToken},
        body: JSON.stringify(payload),
      });
    } catch {
      throw new Error('无法连接本机服务，请确认服务正在运行后重试。');
    }
    let job;
    try {
      job = await response.json();
    } catch {
      throw new Error(`本机服务返回了无效响应（HTTP ${response.status}）。`);
    }
    if (!response.ok) throw new Error(job.error || `本机服务返回 ${response.status}`);
    if (job.id !== input.id) throw new Error('服务返回的视频编号不一致，已拒绝显示。');
    return job;
  })();
  pending.set(key, task);
  task.then(() => pending.delete(key), () => pending.delete(key));
  return task;
}

function seekVideoInPage(seconds) {
  const video = document.querySelector('video');
  if (!video || !Number.isFinite(seconds) || seconds < 0) return {ok: false};
  video.currentTime = seconds;
  return {ok: true, currentTime: video.currentTime};
}

if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
  chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true}).catch(console.error);
  void cleanupOrphanTempTabs(chrome);
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!trustedPanel(chrome, sender)) return false;
    if (message?.type === 'connect-helper') {
      ensureLocalService(chrome, {restart: message.restart === true}).then(
        result => sendResponse(result),
        error => sendResponse({error: error?.message || '连接本机助手失败。'})
      );
      return true;
    }
    if (message?.type === 'open-helper') {
      callNative(chrome, 'open-app').then(
        result => sendResponse(result),
        error => sendResponse({error: error?.message || '无法打开本机助手。'})
      );
      return true;
    }
    if (message?.type === 'seek-video') {
      if (!Number.isInteger(message.tabId) || typeof message.seconds !== 'number') {
        sendResponse({ok: false});
        return false;
      }
      chrome.scripting.executeScript({
        target: {tabId: message.tabId},
        world: 'MAIN',
        func: seekVideoInPage,
        args: [message.seconds],
      }).then(
        res => sendResponse(res?.[0]?.result || {ok: false}),
        () => sendResponse({ok: false})
      );
      return true;
    }
    if (message?.type === 'open-reader') {
      openReaderWindow(chrome, message).then(
        result => sendResponse(result),
        error => sendResponse({error: error?.message || '无法打开大屏阅读窗口。'})
      );
      return true;
    }
    if (message?.type !== 'start-transcription') return false;
    startTranscription(chrome, message).then(
      job => sendResponse({job}),
      error => sendResponse({error: error?.message || '启动任务失败，请重试。'})
    );
    return true;
  });
}

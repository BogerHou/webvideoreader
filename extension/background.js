import {extractDouyinVideo} from './extract.js';

const pending = new Map();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function readVideo(api, tabId) {
  const results = await api.scripting.executeScript({target: {tabId}, world: 'MAIN', func: extractDouyinVideo});
  return results[0]?.result;
}

async function detailVideo(api, id, timing) {
  let temporary;
  try {
    temporary = await api.tabs.create({url: `https://www.douyin.com/video/${id}`, active: false});
    await api.tabs.update(temporary.id, {muted: true});
    const deadline = timing.now() + timing.timeoutMs;
    while (timing.now() < deadline) {
      let result;
      try { result = await readVideo(api, temporary.id); }
      catch { /* A newly created tab can still be navigating or mounting React. */ }
      if (result) {
        if (result.id !== id) throw new Error('详情页视频编号不一致，已拒绝提交。');
        if (result.audioSources?.length || result.videoSources?.length) return result;
      }
      await timing.sleep(500);
    }
    throw new Error('当前视频详情加载未完成，请稍后重试。');
  } finally {
    // Only close the tab created here. Never navigate or close the user's feed.
    if (temporary?.id !== undefined) await api.tabs.remove(temporary.id).catch(() => {});
  }
}

export function startTranscription(api, input, fetcher = globalThis.fetch, timing = {}) {
  if (!Number.isInteger(input?.sourceTabId) || !/^\d{15,22}$/.test(input?.id || '')) {
    return Promise.reject(new Error('当前视频编号或标签页无效，请重新读取。'));
  }
  const key = `${input.sourceTabId}:${input.id}`;
  if (pending.has(key)) return pending.get(key);
  const task = (async () => {
    const {readerToken} = await api.storage.local.get('readerToken');
    if (!readerToken) throw new Error('请先在设置中保存本机连接码。');
    const sourceTab = await api.tabs.get(input.sourceTabId);
    const page = new URL(sourceTab.url || 'about:blank');
    if (page.origin !== 'https://www.douyin.com') throw new Error('请切回抖音视频标签页，再重新读取。');
    const current = await readVideo(api, input.sourceTabId);
    if (!current || current.id !== input.id) throw new Error('页面已切换视频，请先读取新视频。');
    // Feed props can contain prime CDN URLs that reject downloads with HTTP 403.
    // Resolve this exact video's normal detail page, without changing the feed.
    const media = page.pathname === `/video/${input.id}` ? current : await detailVideo(api, input.id, {
      now: timing.now || Date.now, sleep: timing.sleep || wait, timeoutMs: timing.timeoutMs ?? 20000
    });
    // The service worker also submits the task: closing the panel while the
    // detail tab loads must not cancel a transcription the user already started.
    const response = await fetcher('http://127.0.0.1:8765/api/jobs', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: {'Content-Type': 'application/json', 'X-Douyin-Reader-Token': readerToken},
      body: JSON.stringify({video: media})
    });
    const job = await response.json();
    if (!response.ok) throw new Error(job.error || `本机服务返回 ${response.status}`);
    if (job.id !== input.id) throw new Error('服务返回的视频编号不一致，已拒绝显示。');
    return job;
  })();
  pending.set(key, task);
  task.then(() => pending.delete(key), () => pending.delete(key));
  return task;
}

if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
  chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true}).catch(console.error);
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'start-transcription' || sender.id !== chrome.runtime.id) return false;
    startTranscription(chrome, message).then(job => sendResponse({job}), error => sendResponse({error: error.message}));
    return true;
  });
}

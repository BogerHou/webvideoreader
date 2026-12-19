import {platformForUrl, extractorFor, platformLabel, platformOf, safeVideoUrl} from './platforms.js';
import {ReadingSession, readingParagraphs, exportDocument, buildWebChatPrompt, displayTitle, transcriptBody, jobPhase, readableError, parseTimestampSeconds} from './reader.js';

const $ = id => document.getElementById(id);
const session = new ReadingSession();
const extensionMode = typeof chrome !== 'undefined' && !!chrome.runtime?.id;
const base = extensionMode ? 'http://127.0.0.1:8765' : location.origin;

let token = '';
let transcript = '';
let transcriptCharCount = 0;
let pollTimer = null;
let streamController = null;
let progressTimer = null;
let health = null;
let connected = false;
let jobState = '';
let summaryState = '';
let readSerial = 0;
let watching = false;
let helperConnecting = false;
let helperUnavailable = false;
let connectionAttempt = null;
let connectionError = '';
let lastAutoConnect = 0;
let preparing = false;
let lastJob = null;
let savedJobs = [];
let savedTotal = 0;
let currentPage = 'current';
let previousPage = 'current';
let readingSaved = false;
let summaryConfig = null;
let configDirty = false;
let configBusy = false;
let exportChoiceTouched = false;
let summarySubmitting = false;
let summarySubmitError = '';
let renderedSummary = '';
let lastTranscriptKey = '';
let videoDownloadTimer = null;
let videoDownloadTick = null;
let videoDownloadingId = '';
let lastVideoDownload = null;

const autoSummaryAttempts = new Set();
const scrollPositions = {current: 0, library: 0, settings: 0};

const ARK_BASE = 'https://ark.cn-beijing.volces.com/api/v3';
const ARK_DEFAULT_MODEL = 'deepseek-v4-pro-ga-260813';
const LOCAL_DEFAULT_BASE = 'http://127.0.0.1:11434/v1';

function status(text, error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

function time(s = 0) {
  const sec = Math.max(0, Math.floor(s));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const r = sec % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${r.toString().padStart(2, '0')}`;
  return `${m.toString().padStart(2, '0')}:${r.toString().padStart(2, '0')}`;
}

function isPageHidden() {
  return typeof document !== 'undefined' && document.hidden === true;
}

function setConnection(value) {
  connected = value;
  $('connection').classList.toggle('connected', value);
  $('connection-label').textContent = value ? '本机已连接' : helperConnecting ? '正在启动…' : '未连接';
  $('connection-help').textContent = value
    ? '已自动连接本机服务，无需手动配置连接码。'
    : '请确认本机后台服务已启动（可点击“重新连接”自动配对），或展开下方连接帮助。';
  $('connection-notice').hidden = value;
  $('connection-notice-text').textContent = helperConnecting
    ? '正在启动并连接本机服务…'
    : connectionError || '正在连接本机助手…';
  $('reconnect').disabled = helperConnecting;
  $('restart-helper').disabled = helperConnecting;
  $('reconnect').textContent = helperConnecting ? '正在连接…' : '重新连接';
}

async function request(path, body, timeout = 15000, methodOverride = null) {
  if (!token) throw new Error('请先在设置中连接本机服务，首次连接后会自动记住。');
  const method = methodOverride || (body === undefined ? 'GET' : 'POST');
  let response;
  try {
    response = await fetch(base + path, {
      method,
      signal: AbortSignal.timeout(timeout),
      headers: {'Content-Type': 'application/json', 'X-Douyin-Reader-Token': token},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
  } catch {
    connectionError = '本机服务连接中断，正在等待重新连接。';
    setConnection(false);
    throw new Error(connectionError);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    connectionError = `本机服务返回异常响应（HTTP ${response.status}）。`;
    setConnection(false);
    throw new Error(connectionError);
  }
  if (!response.ok) {
    if (response.status === 401) setConnection(false);
    const e = new Error(response.status === 401 ? '连接码已失效，请在设置中重新连接。' : data.error || `本机服务返回 ${response.status}`);
    e.code = response.status;
    throw e;
  }
  setConnection(true);
  return data;
}

function fail(error) {
  status(readableError(error.message), true);
  updateButtons();
}

function selectView(view) {
  document.querySelectorAll('[data-view]').forEach(b => {
    const selected = b.dataset.view === view;
    b.classList.toggle('selected', selected);
    b.setAttribute('aria-selected', String(selected));
    b.tabIndex = selected ? 0 : -1;
  });
  $('summary-view').hidden = view !== 'summary';
  $('transcript-view').hidden = view !== 'transcript';
}

function navigate(page) {
  ++readSerial;
  scrollPositions[currentPage] = window.scrollY;
  if (page === 'settings' && currentPage !== 'settings') previousPage = currentPage;
  currentPage = page;
  $('workspace').hidden = page !== 'current';
  $('library').hidden = page !== 'library';
  $('settings').hidden = page !== 'settings';
  $('settings-toggle')?.setAttribute('aria-expanded', String(page === 'settings'));
  for (const p of ['current', 'library']) {
    $(p + '-nav').classList.toggle('selected', page === p);
    if (page === p) $(p + '-nav').setAttribute('aria-current', 'page');
    else $(p + '-nav').removeAttribute('aria-current');
  }
  window.scrollTo(0, scrollPositions[page]);
  if (page === 'library') refreshJobs();
  if (page === 'settings') {
    if (!configDirty && !configBusy) loadSummarySettings();
    loadObsidianVaults();
  }
  if (page === 'current') {
    if (!readingSaved) watchCurrent();
    if (readingSaved) maybeAutoSummary();
  }
}

function syncProgressTimer() {
  const active =
    preparing ||
    summarySubmitting ||
    ['queued', 'running'].includes(jobState) ||
    ['queued', 'running'].includes(summaryState);
  if (active && !progressTimer) {
    progressTimer = setInterval(updateProgress, 1000);
  } else if (!active && progressTimer) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
}

function updateProgress() {
  updateSummaryProgress();
  const phase = jobPhase(lastJob, preparing);
  $('progress').hidden = !phase;
  if (!phase) {
    if ($('cancel-job')) $('cancel-job').hidden = true;
    return;
  }
  $('progress-label').textContent = lastJob?.message && (
    (phase.step === 1 && /%/.test(lastJob.message)) ||
    (phase.step === 0 && /%|MB|KB|解析|封装|片/.test(lastJob.message))
  )
    ? lastJob.message
    : phase.label;
  document.querySelectorAll('[data-stage]').forEach((el, i) => {
    el.classList.toggle('done', i < phase.step);
    el.classList.toggle('active', i === phase.step);
  });
  $('elapsed').textContent = lastJob?.createdAt
    ? `已等待 ${time(Math.max(0, Date.now() / 1000 - lastJob.createdAt))}`
    : '';
  if ($('cancel-job')) {
    $('cancel-job').hidden = !lastJob || !['queued', 'running'].includes(jobState);
  }
}

function formatBytes(bytes = 0) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function stopVideoDownloadTimers() {
  clearTimeout(videoDownloadTimer);
  videoDownloadTimer = null;
  if (videoDownloadTick) {
    clearInterval(videoDownloadTick);
    videoDownloadTick = null;
  }
}

function setVideoDownloadStatus(text, isError = false) {
  const el = $('video-download-status');
  const box = $('video-download-box');
  if (el) {
    el.textContent = text;
    el.classList?.toggle('error', isError);
  }
  if (box) box.hidden = !text;
  if (!text) {
    if ($('video-download-meta')) $('video-download-meta').textContent = '';
    if ($('video-download-bar')) $('video-download-bar').hidden = true;
    if ($('cancel-video-download')) $('cancel-video-download').hidden = true;
    if ($('reveal-video-download')) $('reveal-video-download').hidden = true;
  }
}

function renderVideoDownload(dl) {
  lastVideoDownload = dl;
  if (!dl) {
    setVideoDownloadStatus('');
    return;
  }
  const active = ['queued', 'running'].includes(dl.state);
  const statusEl = $('video-download-status');
  const box = $('video-download-box');
  const metaEl = $('video-download-meta');
  const bar = $('video-download-bar');
  const fill = $('video-download-fill');
  const cancelBtn = $('cancel-video-download');
  const revealBtn = $('reveal-video-download');

  if (box) box.hidden = false;
  if (dl.state === 'done') {
    const sizeStr = formatBytes(dl.sizeBytes);
    setVideoDownloadStatus(`已下载：${dl.filename}${sizeStr ? ` (${sizeStr})` : ''}`, false);
    if (metaEl) metaEl.textContent = dl.elapsedSeconds ? `用时 ${time(dl.elapsedSeconds)}` : '';
    if (bar) bar.hidden = true;
    if (cancelBtn) cancelBtn.hidden = true;
    if (revealBtn) revealBtn.hidden = !dl.path;
  } else if (dl.state === 'error') {
    setVideoDownloadStatus(dl.error || '视频下载失败。', true);
    if (metaEl) metaEl.textContent = '';
    if (bar) bar.hidden = true;
    if (cancelBtn) cancelBtn.hidden = true;
    if (revealBtn) revealBtn.hidden = true;
  } else if (dl.state === 'cancelled') {
    setVideoDownloadStatus('已取消下载', false);
    if (metaEl) metaEl.textContent = '';
    if (bar) bar.hidden = true;
    if (cancelBtn) cancelBtn.hidden = true;
    if (revealBtn) revealBtn.hidden = true;
  } else {
    if (statusEl) {
      statusEl.textContent = dl.message || '正在下载原视频…';
      statusEl.classList?.remove('error');
    }
    const started = dl.startedAt || dl.createdAt;
    if (metaEl) {
      metaEl.textContent = started ? `已用时 ${time(Math.max(0, Date.now() / 1000 - started))}` : '';
    }
    if (bar && fill) {
      bar.hidden = false;
      const pct = typeof dl.percent === 'number' && Number.isFinite(dl.percent) ? Math.max(0, Math.min(100, dl.percent)) : null;
      if (pct !== null && dl.stage !== 'merging' && dl.stage !== 'resolving') {
        fill.classList?.remove('indeterminate');
        if (fill.style) fill.style.width = `${pct}%`;
      } else {
        fill.classList?.add('indeterminate');
        if (fill.style) fill.style.width = '';
      }
    }
    if (cancelBtn) {
      cancelBtn.hidden = false;
      cancelBtn.disabled = false;
    }
    if (revealBtn) revealBtn.hidden = true;
  }

  if (active && !videoDownloadTick) {
    videoDownloadTick = setInterval(() => {
      const started = lastVideoDownload?.startedAt || lastVideoDownload?.createdAt;
      if ($('video-download-meta') && started && ['queued', 'running'].includes(lastVideoDownload?.state)) {
        $('video-download-meta').textContent = `已用时 ${time(Math.max(0, Date.now() / 1000 - started))}`;
      }
    }, 1000);
  } else if (!active && videoDownloadTick) {
    clearInterval(videoDownloadTick);
    videoDownloadTick = null;
  }
}

function canDownloadVideo(v) {
  return Boolean(v && connected && ['douyin', 'bilibili', 'youtube', 'x'].includes(platformOf(v)));
}

function updateButtons() {
  const v = session.current;
  const busy = preparing || ['queued', 'running'].includes(jobState);
  const hasMedia = extensionMode || v?.audioSources?.length || v?.videoSources?.length || v?.subtitles?.length;
  $('transcribe').disabled = !v || !!v.mediaError || !hasMedia || !connected || health?.transcriptionAvailable === false || busy || jobState === 'done';
  if ($('download-video')) {
    const dlBusy = !!v && videoDownloadingId === v.id;
    $('download-video').disabled = !canDownloadVideo(v) || dlBusy;
    $('download-video').textContent = dlBusy ? '下载中…' : '下载视频';
  }
  $('transcribe').textContent = jobState === 'error' ? '重试转写' : '生成文字稿';
  document.querySelector('.generate-row').hidden = busy || jobState === 'done';
  $('task-area').hidden = !v || jobState === 'done';
  $('task-hint').textContent =
    v?.mediaError ||
    (health?.transcriptionAvailable === false
      ? '缺少本机识别引擎（mlx-audio / BaoCut）'
      : connected
      ? health?.asrBackend === 'mlx'
        ? '字幕优先 · MLX 本机流式转写'
        : '在本机处理，可继续刷视频'
      : '先连接本机服务');

  $('copy').disabled = !transcript;
  if ($('open-reader')) $('open-reader').disabled = !(transcript || lastJob?.summary);
  if ($('copy-for-ai-top')) {
    $('copy-for-ai-top').disabled = !transcript;
    $('copy-for-ai-top').hidden = !!(health?.summaryConfigured && summaryState === 'done');
  }
  if ($('copy-for-ai')) $('copy-for-ai').disabled = !transcript;
  if ($('sync-obsidian')) $('sync-obsidian').disabled = !transcript || !connected;
  $('transcript').classList?.toggle('clickable-prose', !!transcript);
  $('summary').classList?.toggle('clickable-prose', !!(summaryState === 'done' && lastJob?.summary));
  updateExport();
  $('reading-tools').hidden = !transcript;
  $('read-stats').textContent = transcript ? `${transcriptCharCount.toLocaleString('zh-CN')} 字符` : '';
  $('model-settings').textContent = health?.summaryConfigured
    ? `已启用 ${health.summaryModel}。文字稿完成后自动生成详细总结；重开已有稿件会补全缺失的总结。`
    : '自动总结未启用。可填入方舟或本机 Ollama 接口，也可免费一键「复制给免费 AI」。';
  updateProgress();
  syncProgressTimer();
}

function updateExport() {
  const hasSummary = summaryState === 'done' && !!lastJob?.summary;
  $('copy-summary').disabled = !hasSummary;
  if (hasSummary && !exportChoiceTouched) $('export-content').value = 'both';
  const kind = $('export-content').value;
  $('download').disabled = !lastJob || !transcript || (kind !== 'transcript' && !hasSummary);
  $('export-hint').textContent = !transcript
    ? '文字稿完成后可导出。'
    : kind !== 'transcript' && !hasSummary
    ? 'AI 总结尚未完成，可先选择“仅文字稿”。'
    : '保存完整内容、原视频链接和来源信息。';
}

function updateSummaryProgress() {
  const pending = summarySubmitting || ['queued', 'running'].includes(summaryState);
  let label = '等待文字稿';
  let detail = '';
  let state = 'waiting';
  if (summaryState === 'done') {
    state = 'done';
    label = '详细总结已完成';
    detail = '';
  } else if (summaryState === 'error' || summarySubmitError) {
    state = 'error';
    label = '总结失败';
    detail = lastJob?.summaryError || summarySubmitError;
  } else if (summaryState === 'running') {
    state = 'running';
    label = '正在生成详细总结';
    detail = '正在流式整理要点…';
  } else if (summaryState === 'queued') {
    state = 'queued';
    label = '总结已排队';
    detail = '等待前一个总结完成。';
  } else if (summarySubmitting) {
    state = 'submitting';
    label = '正在提交总结';
    detail = '';
  } else if (!connected) {
    state = 'disconnected';
    label = '等待本机连接';
    detail = '连接本机服务后自动同步。';
  } else if (!health?.summaryConfigured) {
    state = 'unconfigured';
    label = '自动总结未启用';
    detail = '可在设置配置免费本机 Ollama 或方舟 API，或直接“给免费 AI”。';
  } else if (jobState === 'error') {
    label = '等待文字稿完成';
    detail = '先重试语音转写。';
  } else if (transcript) {
    label = '准备生成详细总结';
    detail = '';
  }
  $('summary-task').dataset.state = state;
  $('summary-task-label').textContent = label;
  $('summary-task-detail').textContent = detail;
  $('summary-task-detail').hidden = !detail;
  $('summary').setAttribute('aria-busy', String(pending));
  const started = summaryState === 'running' ? lastJob?.summaryStartedAt : summaryState === 'queued' ? lastJob?.summaryQueuedAt : null;
  $('summary-elapsed').textContent = started
    ? `已${summaryState === 'queued' ? '等待' : '用时'} ${time(Math.max(0, Date.now() / 1000 - started))}`
    : summaryState === 'done' && lastJob?.summaryElapsedSeconds != null
    ? `用时 ${time(lastJob.summaryElapsedSeconds)}`
    : '';
  $('summarize').hidden = false;
  $('summarize').disabled = !transcript || !connected || !health?.summaryConfigured || pending;
  $('summarize').textContent = pending ? '正在处理…' : summaryState === 'done' ? '重新总结' : state === 'error' ? '重试详细总结' : '生成详细总结';
  if ($('summarize-chunked')) {
    const isOversize = state === 'error' && /45,000|分段/.test(detail || '');
    $('summarize-chunked').hidden = !isOversize || !transcript || !connected || !health?.summaryConfigured || pending;
  }
  if ($('copy-for-ai')) {
    $('copy-for-ai').hidden = !!health?.summaryConfigured || summaryState === 'done';
  }
  $('configure-summary').hidden = !!health?.summaryConfigured && state !== 'error';
  if ($('summary-hint')) $('summary-hint').textContent = '';
  $('summary-tab').textContent = pending
    ? '摘要 · 生成中'
    : summaryState === 'error' || summarySubmitError
    ? '摘要 · 需重试'
    : summaryState === 'done'
    ? '摘要 · 已完成'
    : '摘要';
}

function appendInlineFormatted(el, value) {
  // Model output stays text. Only inline code and bold have presentation.
  for (const part of value.split(/(`[^`\n]+`|\*\*[^*]+\*\*)/g)) {
    if (!part) continue;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      const strong = document.createElement('strong');
      strong.textContent = part.slice(2, -2);
      el.append(strong);
    } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      const code = document.createElement('code');
      code.textContent = part.slice(1, -1);
      el.append(code);
    } else {
      el.append(document.createTextNode(part));
    }
  }
}

function renderSummary(text) {
  if (text === renderedSummary) return;
  renderedSummary = text;
  $('summary').replaceChildren();
  let list = null;
  let listTag = null;
  let codeBlock = null;
  let codeLines = [];

  for (const line of String(text || '').split('\n')) {
    if (/^\s*```/.test(line)) {
      list = null;
      listTag = null;
      if (codeBlock) {
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = codeLines.join('\n');
        pre.append(code);
        $('summary').append(pre);
        codeBlock = null;
        codeLines = [];
      } else {
        codeBlock = true;
        codeLines = [];
      }
      continue;
    }
    if (codeBlock) {
      codeLines.push(line);
      continue;
    }
    if (!line.trim()) {
      list = null;
      listTag = null;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    const quote = line.match(/^>\s?(.*)$/);

    if (heading) {
      list = null;
      listTag = null;
      const level = heading[1].length <= 2 ? 'h3' : 'h4';
      const el = document.createElement(level);
      appendInlineFormatted(el, heading[2]);
      $('summary').append(el);
    } else if (ordered || bullet) {
      const tag = ordered ? 'ol' : 'ul';
      if (!list || listTag !== tag) {
        list = document.createElement(tag);
        listTag = tag;
        $('summary').append(list);
      }
      const li = document.createElement('li');
      appendInlineFormatted(li, (ordered || bullet)[1]);
      list.append(li);
    } else if (quote) {
      list = null;
      listTag = null;
      const bq = document.createElement('blockquote');
      appendInlineFormatted(bq, quote[1]);
      $('summary').append(bq);
    } else {
      list = null;
      listTag = null;
      const p = document.createElement('p');
      appendInlineFormatted(p, line);
      $('summary').append(p);
    }
  }
  if (codeBlock && codeLines.length) {
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = codeLines.join('\n');
    pre.append(code);
    $('summary').append(pre);
  }
}

function maybeAutoSummary() {
  if (
    currentPage !== 'current' ||
    !transcript ||
    !health?.summaryConfigured ||
    !health?.automaticSummarySupported ||
    !connected ||
    summaryState ||
    summarySubmitting ||
    summarySubmitError
  ) {
    return;
  }
  const key = `${session.current?.id}:${health.summaryRevision}`;
  if (autoSummaryAttempts.has(key)) return;
  autoSummaryAttempts.add(key);
  void startSummary(true);
}

async function startSummary(automatic = false, {force = false, chunked = undefined} = {}) {
  const v = session.current;
  const epoch = session.epoch;
  if (!v || !transcript || summarySubmitting) return;
  summarySubmitting = true;
  summarySubmitError = '';
  updateSummaryProgress();
  try {
    const style = $('summary-style')?.value || 'detailed';
    const job = await request('/api/summarize', {
      id: v.id,
      configRevision: health?.summaryRevision,
      automatic,
      force,
      style,
      ...(chunked === undefined ? {} : {chunked}),
    });
    if (session.accepts(epoch, v.id)) {
      summarySubmitting = false;
      renderJob(job);
      await subscribeJob(v.id, epoch);
    }
  } catch (e) {
    if (session.accepts(epoch, v.id)) {
      summarySubmitError = e.message;
      summarySubmitting = false;
      updateSummaryProgress();
      if (!e.code) pollTimer = setTimeout(() => poll(v.id, epoch), 2000);
    }
  } finally {
    if (session.accepts(epoch, v.id)) {
      summarySubmitting = false;
      updateSummaryProgress();
    }
  }
}

function seekPageVideo(seconds) {
  if (!extensionMode || seconds == null) return;
  const tabId = session.current?.sourceTabId;
  if (!Number.isInteger(tabId)) return;
  chrome.runtime.sendMessage({type: 'seek-video', tabId, seconds}).catch(() => {});
}

function renderTranscriptText(rawText) {
  const key = `${session.current?.id}:${rawText.length}:${rawText.slice(-32)}`;
  if (key === lastTranscriptKey) return;
  lastTranscriptKey = key;
  $('transcript').classList.remove('empty-copy');
  $('transcript').replaceChildren(
    ...readingParagraphs(transcriptBody(rawText)).map(part => {
      const p = document.createElement('p');
      const cueSpeaker = part.match(/^(\[\d{2,}:\d{2}(?::\d{2})?\])\s+\*\*([^*]+):\*\*\s*/);
      const cuePlain = !cueSpeaker && part.match(/^(\[\d{2,}:\d{2}(?::\d{2})?\])\s+/);
      const match = cueSpeaker || cuePlain;
      if (match) {
        const stamp = match[1];
        const sec = parseTimestampSeconds(stamp);
        const row = document.createElement('span');
        row.className = 'cue-row';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cue-time';
        btn.textContent = stamp;
        btn.title = '点击跳转到视频该时间点';
        btn.onclick = () => seekPageVideo(sec);
        row.append(btn);
        if (cueSpeaker) {
          const label = document.createElement('span');
          label.className = 'cue-label';
          label.textContent = cueSpeaker[2].replace(/^Speaker (\d+)$/, '说话人 $1');
          row.append(label);
        }
        p.append(row, document.createTextNode(part.slice(match[0].length)));
      } else {
        p.textContent = part;
      }
      return p;
    })
  );
}

function closeStream() {
  if (streamController) {
    streamController.abort();
    streamController = null;
  }
}

function showVideo(v) {
  session.select(v);
  exportChoiceTouched = false;
  $('export-panel').open = false;
  $('export-content').value = 'transcript';
  clearTimeout(pollTimer);
  stopVideoDownloadTimers();
  videoDownloadingId = '';
  lastVideoDownload = null;
  setVideoDownloadStatus('');
  closeStream();
  summarySubmitting = false;
  summarySubmitError = '';
  renderedSummary = '';
  lastTranscriptKey = '';
  transcript = '';
  transcriptCharCount = 0;
  jobState = '';
  summaryState = '';
  lastJob = null;
  preparing = false;

  $('page-change').hidden = true;
  $('video').hidden = !v;
  $('empty-video').hidden = !!v;
  $('reading').hidden = !v;
  $('video-details').open = false;
  $('read-stats').textContent = '';
  $('summary-source').textContent = '';
  $('summary').replaceChildren();
  $('native-summary-details').hidden = !v?.nativeSummary;
  $('native-summary-text').textContent = v?.nativeSummary || '';
  $('chapters').replaceChildren();
  $('native-chapters').hidden = !v?.chapters?.length;

  for (const c of v?.chapters || []) {
    const div = document.createElement('div');
    div.className = 'chapter';
    const stampBtn = document.createElement('button');
    stampBtn.type = 'button';
    stampBtn.className = 'cue-time chapter-time';
    stampBtn.textContent = time(c.start);
    stampBtn.onclick = () => seekPageVideo(c.start);
    const heading = document.createElement('strong');
    heading.textContent = c.title;
    div.append(stampBtn, heading);
    if (c.detail) {
      const p = document.createElement('p');
      p.textContent = c.detail;
      div.append(p);
    }
    $('chapters').append(div);
  }

  $('transcript').classList.add('empty-copy');
  $('transcript').textContent = '点一下“生成文字稿”，就能在这里阅读全文。处理期间可以继续刷视频。';
  selectView('transcript');

  if (v) {
    const plat = platformOf(v);
    $('title').textContent = displayTitle(v.title);
    $('description').textContent = v.title;
    $('meta').textContent = [
      platformLabel(v),
      plat === 'bilibili' && v.part && v.partCount !== 1 ? `P${v.part}` : plat === 'bilibili' && v.part && !v.partCount ? `P${v.part}` : '',
      v.author,
      time(v.duration),
    ]
      .filter(Boolean)
      .join(' · ');
    const safeUrl = safeVideoUrl(v.url);
    if (safeUrl) {
      $('source').href = safeUrl;
      $('source').hidden = false;
    } else {
      $('source').removeAttribute('href');
      $('source').hidden = true;
    }
    $('video-id').textContent = `视频 ${v.id}`;
    status('');
  } else {
    status('');
  }
  scrollPositions.current = 0;
  if (currentPage === 'current') window.scrollTo(0, 0);
  updateButtons();
  if (v && token) void checkExistingVideoDownload(v.id, session.epoch);
}

async function extractCurrent() {
  if (!extensionMode) return request('/api/sample');
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  const platform = platformForUrl(tab?.url);
  if (!tab?.id || !platform) throw new Error('切回抖音、B 站、YouTube 或 X 视频页，侧栏会自动识别。');
  const results = await chrome.scripting.executeScript({
    target: {tabId: tab.id},
    world: 'MAIN',
    func: extractorFor(platform),
    args: [false, true],
  });
  const [stillActive] = await chrome.tabs.query({active: true, currentWindow: true});
  if (stillActive?.id !== tab.id) throw new Error('标签页已切换，请重新识别当前视频。');
  const extracted = results[0]?.result;
  if (extracted?.__extractError) throw new Error(extracted.__extractError);
  if (!extracted) throw new Error('当前视频还没加载好，或属于暂不支持的直播、图文。');
  return {...extracted, sourceTabId: tab.id};
}

async function readCurrent() {
  readingSaved = false;
  const serial = ++readSerial;
  $('read').disabled = true;
  $('empty-read').disabled = true;
  try {
    const v = await extractCurrent();
    if (serial !== readSerial) return;
    showVideo(v);
    if (token) await poll(v.id, session.epoch, true);
  } catch (e) {
    if (serial === readSerial) {
      showVideo(null);
      fail(e);
    }
  } finally {
    $('read').disabled = false;
    $('empty-read').disabled = false;
  }
}

function renderJob(job) {
  lastJob = job;
  jobState = job.state;
  summaryState = job.summaryState || '';
  if (job.state === 'done') {
    if (transcript !== job.transcript) {
      transcript = job.transcript;
      transcriptCharCount = Array.from(transcript).length;
      renderTranscriptText(transcript);
    }
    const srcLabel = job.transcriptSource === 'subtitle' ? '字幕提取' : '本机转写';
    $('transcript-source').textContent = srcLabel;
    status('');
  } else if (job.state === 'error') {
    status(readableError(job.error) || '转写失败，可以重试。', true);
    if (!transcript) $('transcript').textContent = '转写还没有完成。可以重试，或先阅读已有摘要。';
  } else {
    status('');
    if (job.partialTranscript) {
      renderTranscriptText(job.partialTranscript);
    } else {
      $('transcript').textContent = '全文完成后会自动显示在这里，分段结果也会实时流式出现。';
    }
  }
  if (summaryState) summarySubmitError = '';
  if (summaryState === 'done') {
    $('summary-source').textContent = `根据完整文字稿生成 · ${job.summaryModel || 'AI 总结'}`;
    renderSummary(job.summary || '');
  }
  updateButtons();
  maybeAutoSummary();
}

async function subscribeJob(id, epoch) {
  clearTimeout(pollTimer);
  stopVideoDownloadTimers();
  videoDownloadingId = '';
  lastVideoDownload = null;
  setVideoDownloadStatus('');
  closeStream();
  if (!token || typeof ReadableStream === 'undefined') {
    return poll(id, epoch);
  }
  const controller = new AbortController();
  streamController = controller;
  try {
    const resp = await fetch(base + '/api/jobs/' + encodeURIComponent(id) + '/stream', {
      headers: {'X-Douyin-Reader-Token': token},
      signal: controller.signal,
    });
    if (!resp.ok || !resp.body?.getReader) {
      closeStream();
      return poll(id, epoch);
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (!session.accepts(epoch, id)) break;
      buffer += decoder.decode(value, {stream: true});
      let sep;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const rawEvent = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let evName = 'message';
        const dataLines = [];
        for (const line of rawEvent.split('\n')) {
          if (line.startsWith('event:')) evName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) continue;
        let payload;
        try { payload = JSON.parse(dataLines.join('\n')); } catch { continue; }
        if (!session.accepts(epoch, id)) break;
        if (evName === 'snapshot' || evName === 'done' || evName === 'error' || evName === 'cancelled') {
          renderJob(payload);
        } else if (evName === 'progress') {
          if (lastJob) {
            lastJob = {...lastJob, ...payload};
            if (payload.summaryState) summaryState = payload.summaryState;
            updateButtons();
          }
        } else if (evName === 'segment') {
          if (lastJob) {
            lastJob = {...lastJob, partialTranscript: payload.partialTranscript, message: payload.message, progress: payload.progress};
          }
          if (payload.partialTranscript) renderTranscriptText(payload.partialTranscript);
          updateButtons();
        } else if (evName === 'summary_delta') {
          summaryState = 'running';
          if (payload.summary) {
            $('summary-source').textContent = `正在流式生成总结 · ${lastJob?.summaryModel || health?.summaryModel || 'AI'}`;
            renderSummary(payload.summary);
          }
          updateButtons();
        }
      }
    }
    if (session.accepts(epoch, id)) {
      await refreshJobs();
    }
  } catch (e) {
    if (e?.name !== 'AbortError' && session.accepts(epoch, id)) {
      pollTimer = setTimeout(() => poll(id, epoch), 2000);
    }
  } finally {
    if (streamController === controller) streamController = null;
  }
}

async function poll(id, epoch, optional = false) {
  clearTimeout(pollTimer);
  try {
    const job = await request('/api/jobs/' + encodeURIComponent(id));
    if (!session.accepts(epoch, id)) return;
    if (job.id !== id) throw new Error('服务返回的视频编号不一致，已拒绝显示。');
    renderJob(job);
    if (['queued', 'running'].includes(job.state) || ['queued', 'running'].includes(job.summaryState)) {
      pollTimer = setTimeout(() => poll(id, epoch), 2000);
    } else {
      await refreshJobs();
    }
  } catch (e) {
    if (!session.accepts(epoch, id)) return;
    if (optional && e.code === 404) return;
    fail(e);
    if (!e.code) pollTimer = setTimeout(() => poll(id, epoch), 5000);
  }
}

function renderLibrary() {
  const query = $('job-search').value.trim().toLocaleLowerCase();
  const platFilter = $('library-platform')?.value || 'all';
  const matches = savedJobs.filter(j => {
    if (platFilter !== 'all' && platformOf(j) !== platFilter) return false;
    return `${j.title} ${j.author || ''}`.toLocaleLowerCase().includes(query);
  });
  $('jobs').replaceChildren();
  $('library-hint').textContent = query || platFilter !== 'all'
    ? `找到 ${matches.length} 条稿件`
    : `共 ${savedTotal || savedJobs.length} 条任务 · 保存在本机`;

  for (const job of matches) {
    const row = document.createElement('div');
    row.className = 'job-row';
    row.setAttribute('role', 'listitem');

    const button = document.createElement('button');
    button.className = 'job';
    const title = document.createElement('span');
    title.className = 'job-title';
    title.textContent = displayTitle(job.title);
    const meta = document.createElement('span');
    meta.className = 'job-meta';
    const author = document.createElement('span');
    author.textContent = [platformLabel(job), job.part ? `P${job.part}` : '', job.author, time(job.duration)]
      .filter(Boolean)
      .join(' · ');

    const badges = document.createElement('span');
    badges.className = 'job-badges';
    if (job.transcriptSource === 'subtitle') {
      const subBadge = document.createElement('span');
      subBadge.className = 'job-badge';
      subBadge.textContent = '字幕';
      badges.append(subBadge);
    }
    if (job.summaryState === 'done') {
      const sumBadge = document.createElement('span');
      sumBadge.className = 'job-badge done';
      sumBadge.textContent = '已总结';
      badges.append(sumBadge);
    }
    const state = document.createElement('span');
    state.className = 'job-state' + (job.state === 'error' ? ' error' : '');
    state.textContent = ({done: '已保存', running: '转写中', queued: '排队中', error: '需重试'})[job.state] || job.state;
    badges.append(state);

    meta.append(author, badges);
    button.append(title, meta);
    button.onclick = () => {
      ++readSerial;
      readingSaved = true;
      showVideo(job);
      navigate('current');
      $('page-change').hidden = false;
      $('page-change-text').textContent = '已暂停跟随，可以安心阅读这篇稿件。';
      poll(job.id, session.epoch);
    };
    row.onclick = () => button.onclick();

    const openBtn = document.createElement('button');
    openBtn.className = 'job-open-reader';
    openBtn.title = '大屏阅读';
    openBtn.setAttribute('aria-label', `大屏阅读 ${displayTitle(job.title)}`);
    openBtn.textContent = '大屏';
    openBtn.disabled = job.state !== 'done' && job.summaryState !== 'done';
    openBtn.onclick = e => {
      e?.stopPropagation?.();
      openBigScreen(job.summaryState === 'done' ? 'split' : 'transcript', job.id, null);
    };

    const del = document.createElement('button');
    del.className = 'job-delete';
    del.title = '删除稿件与缓存';
    del.setAttribute('aria-label', `删除 ${displayTitle(job.title)}`);
    del.textContent = '删';
    del.disabled = ['queued', 'running'].includes(job.state) || ['queued', 'running'].includes(job.summaryState);
    del.onclick = async e => {
      e?.stopPropagation?.();
      del.disabled = true;
      try {
        await request('/api/jobs/' + encodeURIComponent(job.id), undefined, 10000, 'DELETE');
        if (session.current?.id === job.id && readingSaved) showVideo(null);
        await refreshJobs();
      } catch (err) {
        $('library-hint').textContent = err.message;
        del.disabled = false;
      }
    };

    row.append(button, openBtn, del);
    $('jobs').append(row);
  }
  if (!matches.length) {
    const p = document.createElement('p');
    p.className = 'empty-copy';
    p.textContent = query || platFilter !== 'all'
      ? '没有匹配的稿件。'
      : '还没有保存的稿件。从当前视频开始生成第一篇。';
    $('jobs').append(p);
  }
}

async function refreshJobs() {
  if (!token) {
    $('library-hint').textContent = '连接本机服务后，可以查看已保存的稿件。';
    return;
  }
  try {
    const result = await request('/api/jobs?withTotal=1');
    const changed = JSON.stringify(result.jobs) !== JSON.stringify(savedJobs) || result.total !== savedTotal;
    savedJobs = result.jobs;
    savedTotal = result.total ?? savedJobs.length;
    $('job-count').textContent = savedTotal ? String(savedTotal) : '';
    if (changed || !$('jobs').children.length) renderLibrary();
    updateButtons();
  } catch (e) {
    $('library-hint').textContent = e.message;
    updateButtons();
  }
}

async function autoPairLocalService() {
  if (!extensionMode) return null;
  try {
    let resp = await fetch(base + '/api/pair', {
      method: 'GET',
      signal: AbortSignal.timeout(3000),
      headers: {'X-WVR-Pair': '1'},
    });
    if (resp.status === 400) {
      resp = await fetch(base + '/api/pair', {
        method: 'POST',
        signal: AbortSignal.timeout(3000),
        headers: {'Content-Type': 'application/json', 'X-WVR-Pair': '1'},
        body: '{}',
      });
    }
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data?.ok || typeof data.token !== 'string' || data.token.length < 20) return null;
    await chrome.storage.local.set({readerToken: data.token});
    return data.token;
  } catch {
    return null;
  }
}

async function connect({manual = false, restart = false} = {}) {
  if (!restart && connectionAttempt) return connectionAttempt;
  const task = (async () => {
    try {
      if (restart || !token) throw new Error('需要本机连接');
      health = await request('/api/health');
    } catch (previous) {
      if (!extensionMode || manual) throw previous;
      helperConnecting = true;
      connectionError = '';
      setConnection(false);
      try {
        if (!restart) {
          const pairedToken = await autoPairLocalService();
          if (pairedToken) {
            helperUnavailable = false;
            token = pairedToken;
            $('token').value = '';
            health = await request('/api/health');
            connectionError = '';
            setConnection(true);
            updateButtons();
            await refreshJobs();
            return;
          }
        }
        const response = await chrome.runtime.sendMessage({type: 'connect-helper', restart});
        if (response?.error) {
          if (/请先打开|尚未配对/.test(response.error)) helperUnavailable = true;
          throw new Error(response.error);
        }
        if (!response?.ok || !response.token) throw new Error('请重载“视频文字稿”扩展，再打开侧栏连接本机服务。');
        helperUnavailable = false;
        token = response.token;
        $('token').value = '';
        health = await request('/api/health');
      } finally {
        helperConnecting = false;
        setConnection(connected);
      }
    }
    connectionError = '';
    setConnection(true);
    updateButtons();
    await refreshJobs();
  })();
  connectionAttempt = task;
  try {
    await task;
  } catch (e) {
    connectionError = e.message;
    setConnection(false);
    throw e;
  } finally {
    if (connectionAttempt === task) connectionAttempt = null;
  }
}

async function automaticReconnect() {
  if (isPageHidden() || helperUnavailable || connected || helperConnecting || connectionAttempt || Date.now() - lastAutoConnect < 60000) return;
  lastAutoConnect = Date.now();
  try {
    await connect();
    if (session.current) await poll(session.current.id, session.epoch, true);
  } catch (e) {
    $('settings-status').textContent = e.message;
    updateButtons();
  }
}

async function watchCurrent() {
  if (watching || isPageHidden() || preparing || !extensionMode || currentPage !== 'current' || readingSaved) return;
  watching = true;
  const serial = readSerial;
  try {
    const v = await extractCurrent();
    if (serial !== readSerial || currentPage !== 'current' || readingSaved || preparing) return;
    if (v.id !== session.current?.id) {
      ++readSerial;
      showVideo(v);
      if (token) void poll(v.id, session.epoch, true);
    } else {
      session.current = {...session.current, ...v};
      maybeAutoSummary();
    }
  } catch (e) {
    if (serial !== readSerial || currentPage !== 'current' || readingSaved || preparing) return;
    if (session.current) {
      ++readSerial;
      showVideo(null);
    }
    status(e.message);
  } finally {
    watching = false;
  }
}

async function checkExistingVideoDownload(id, epoch) {
  try {
    const resp = await fetch(base + '/api/download-video/' + encodeURIComponent(id), {
      signal: AbortSignal.timeout(3000),
      headers: {'X-Douyin-Reader-Token': token},
    });
    if (!resp.ok) return;
    const dl = await resp.json();
    if (!session.accepts(epoch, id) || !dl?.id) return;
    if (['queued', 'running'].includes(dl.state)) {
      videoDownloadingId = id;
      renderVideoDownload(dl);
      updateButtons();
      videoDownloadTimer = setTimeout(() => pollVideoDownload(id, epoch), 1000);
    } else if (dl.state === 'done' || dl.state === 'error') {
      renderVideoDownload(dl);
    }
  } catch {}
}

async function pollVideoDownload(id, epoch) {
  clearTimeout(videoDownloadTimer);
  try {
    const dl = await request('/api/download-video/' + encodeURIComponent(id));
    if (!session.accepts(epoch, id)) return;
    if (['done', 'error', 'cancelled'].includes(dl.state)) {
      stopVideoDownloadTimers();
      videoDownloadingId = '';
      renderVideoDownload(dl);
      updateButtons();
      return;
    }
    renderVideoDownload(dl);
    videoDownloadTimer = setTimeout(() => pollVideoDownload(id, epoch), 900);
  } catch (e) {
    if (!session.accepts(epoch, id)) return;
    stopVideoDownloadTimers();
    videoDownloadingId = '';
    setVideoDownloadStatus(e.message || '无法查询下载进度。', true);
    updateButtons();
  }
}

if ($('cancel-video-download')) {
  $('cancel-video-download').onclick = async () => {
    const v = session.current;
    if (!v) return;
    $('cancel-video-download').disabled = true;
    try {
      await request('/api/download-video/' + encodeURIComponent(v.id) + '/cancel', {});
      setVideoDownloadStatus('正在取消下载…');
    } catch (e) {
      setVideoDownloadStatus(e.message || '取消下载失败。', true);
      $('cancel-video-download').disabled = false;
    }
  };
}

if ($('reveal-video-download')) {
  $('reveal-video-download').onclick = async () => {
    if (!lastVideoDownload?.path) return;
    try {
      await request('/api/reveal-file', {path: lastVideoDownload.path});
    } catch (e) {
      status(e.message || '无法打开访达。', true);
    }
  };
}

if ($('download-video')) {
  $('download-video').onclick = async () => {
    const v = session.current;
    const epoch = session.epoch;
    if (!v || !canDownloadVideo(v) || videoDownloadingId === v.id) return;
    videoDownloadingId = v.id;
    renderVideoDownload({state: 'queued', stage: 'resolving', message: '正在准备下载原视频…', startedAt: Date.now() / 1000});
    updateButtons();
    try {
      const payload = {
        id: v.id,
        platform: platformOf(v),
        url: v.url || '',
        title: v.title || '视频',
        author: v.author || '',
        duration: Number(v.duration || 0),
        ...(Number.isInteger(v.sourceTabId) ? {sourceTabId: v.sourceTabId} : {}),
      };
      let dl;
      if (extensionMode) {
        const res = await chrome.runtime.sendMessage({type: 'download-video', ...payload});
        if (res?.error) throw new Error(res.error);
        dl = res?.download;
      } else {
        dl = await request('/api/download-video', {video: payload});
      }
      if (!session.accepts(epoch, v.id)) return;
      if (!dl) throw new Error('未能启动视频下载，请在 chrome://extensions 重新加载影读。');
      renderVideoDownload(dl);
      videoDownloadTimer = setTimeout(() => pollVideoDownload(v.id, epoch), 800);
    } catch (e) {
      if (!session.accepts(epoch, v.id)) return;
      stopVideoDownloadTimers();
      videoDownloadingId = '';
      renderVideoDownload({state: 'error', error: e.message || '视频下载失败。'});
      updateButtons();
    }
  };
}

$('read').onclick = readCurrent;
$('empty-read').onclick = readCurrent;
$('switch-video').onclick = readCurrent;

$('transcribe').onclick = async () => {
  const v = session.current;
  const epoch = session.epoch;
  if (!v) return;
  preparing = true;
  lastJob = null;
  updateButtons();
  status('');
  try {
    const fresh = await extractCurrent();
    if (!session.accepts(epoch, v.id)) return;
    if (fresh.id !== v.id) throw new Error('页面已换到另一条视频，请先切到新视频，或回原视频后重试。');
    const language = $('asr-language')?.value || 'auto';
    let job;
    if (extensionMode) {
      const result = await chrome.runtime.sendMessage({
        type: 'start-transcription',
        sourceTabId: fresh.sourceTabId,
        id: fresh.id,
        language,
        preferSubtitles: true,
      });
      if (result?.error) throw new Error(result.error);
      if (!result?.job) throw new Error('请在 Chrome 扩展管理页重新加载“视频文字稿”，更新后台程序。');
      job = result.job;
    } else {
      job = await request('/api/jobs', {video: {...fresh, language}});
    }
    if (session.accepts(epoch, v.id)) {
      preparing = false;
      renderJob(job);
      if (['queued', 'running'].includes(job.state) || ['queued', 'running'].includes(job.summaryState)) {
        await subscribeJob(v.id, epoch);
      }
      await refreshJobs();
    }
  } catch (e) {
    if (session.accepts(epoch, v.id)) {
      preparing = false;
      fail(e);
    }
  } finally {
    if (session.accepts(epoch, v.id)) {
      preparing = false;
      updateButtons();
    }
  }
};

if ($('cancel-job')) {
  $('cancel-job').onclick = async () => {
    const v = session.current;
    if (!v) return;
    $('cancel-job').disabled = true;
    try {
      const job = await request('/api/jobs/' + encodeURIComponent(v.id) + '/cancel', {});
      renderJob(job);
    } catch (e) {
      status(e.message, true);
    } finally {
      $('cancel-job').disabled = false;
    }
  };
}

$('summarize').onclick = () => startSummary(false, {force: summaryState === 'done'});
if ($('summarize-chunked')) {
  $('summarize-chunked').onclick = () => startSummary(false, {force: true, chunked: true});
}

$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(transcript);
    status('已复制完整原稿');
  } catch {
    status('复制失败，请使用“导出”保存文字稿。', true);
  }
};

$('copy-summary').onclick = async () => {
  try {
    if (summaryState !== 'done' || !lastJob?.summary) return;
    await navigator.clipboard.writeText(lastJob.summary);
    status('已复制完整 AI 总结');
  } catch {
    status('复制失败，请使用导出保存总结。', true);
  }
};

function openBigScreen(view = 'split', jobId = session.current?.id, tabId = session.current?.sourceTabId) {
  if (!jobId) return;
  const normalizedView = ['split', 'summary', 'transcript'].includes(view) ? view : 'split';
  if (extensionMode) {
    chrome.runtime.sendMessage({
      type: 'open-reader',
      jobId,
      view: normalizedView,
      ...(Number.isInteger(tabId) ? {tabId} : {}),
    }).catch(() => {});
  } else {
    const p = new URLSearchParams({id: jobId, view: normalizedView});
    if (Number.isInteger(tabId)) p.set('tabId', String(tabId));
    window.open?.('/reader-view.html?' + p.toString(), 'clipread-reader', 'popup,width=1180,height=840');
  }
}

if ($('open-reader')) {
  $('open-reader').onclick = () => {
    openBigScreen(summaryState === 'done' && lastJob?.summary ? 'split' : 'transcript');
  };
}

$('transcript').onclick = e => {
  if (!transcript) return;
  if (e?.target?.closest?.('button, a')) return;
  if (window.getSelection?.()?.toString?.().trim()) return;
  openBigScreen('transcript');
};

$('summary').onclick = e => {
  if (!lastJob?.summary) return;
  if (e?.target?.closest?.('button, a')) return;
  if (window.getSelection?.()?.toString?.().trim()) return;
  openBigScreen('summary');
};

if ($('native-summary-text')) {
  $('native-summary-text').onclick = e => {
    if (!session.current?.id || !session.current?.nativeSummary) return;
    if (e?.target?.closest?.('button, a')) return;
    if (window.getSelection?.()?.toString?.().trim()) return;
    openBigScreen('summary');
  };
}

async function copyForFreeAi() {
  if (!transcript) return;
  try {
    const promptText = buildWebChatPrompt(session.current, transcript);
    await navigator.clipboard.writeText(promptText);
    status('已复制提示词和全文，可直接粘贴到免费网页 AI');
  } catch {
    status('复制失败，请检查剪贴板权限。', true);
  }
}

if ($('copy-for-ai')) $('copy-for-ai').onclick = copyForFreeAi;
if ($('copy-for-ai-top')) $('copy-for-ai-top').onclick = copyForFreeAi;

if ($('sync-obsidian')) {
  $('sync-obsidian').onclick = async () => {
    const v = session.current;
    if (!v || !transcript) return;
    const btn = $('sync-obsidian');
    btn.disabled = true;
    try {
      const res = await request('/api/jobs/' + encodeURIComponent(v.id) + '/export-obsidian', {});
      if (res.split && res.files?.length === 2) {
        status('已分别保存到 Obsidian（文字稿 + 摘要）');
      } else {
        status(`已保存到 Obsidian：${res.filename}`);
      }
    } catch (e) {
      if (/尚未设置导出文件夹/.test(e.message || '')) {
        navigate('settings');
        ($('export-split')?.checked ? $('export-split-fields') : $('export-dir'))?.scrollIntoView({block: 'center'});
        configStatus('请先选择 Obsidian 或本地导出文件夹，再点击保存配置。', true);
      } else {
        status(e.message, true);
      }
    } finally {
      btn.disabled = !transcript || !connected;
    }
  };
}

$('export-content').onchange = () => {
  exportChoiceTouched = true;
  updateExport();
};

$('download').onclick = () => {
  try {
    const result = exportDocument(session.current, lastJob, $('export-content').value, $('export-format').value);
    const url = URL.createObjectURL(new Blob([result.text], {type: result.mime}));
    const a = document.createElement('a');
    a.href = url;
    a.download = result.filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    status('已开始下载，请查看浏览器下载记录。');
  } catch (e) {
    status(e.message, true);
  }
};

$('current-nav').onclick = () => {
  readingSaved = false;
  navigate('current');
};
$('library-nav').onclick = () => navigate('library');
$('settings-toggle').onclick = $('connection').onclick = () => navigate('settings');
$('close-settings').onclick = () => navigate(previousPage);

async function reconnect(save = false, restart = false) {
  $('settings-status').textContent = restart ? '正在安全重启…' : '正在连接…';
  $('settings-status').classList.remove('error');
  const previousToken = token;
  if (save) token = $('token').value.trim();
  try {
    helperUnavailable = false;
    await connect({manual: save, restart});
    if (currentPage === 'settings' && !configDirty) await loadSummarySettings();
    if (save) {
      if (extensionMode) await chrome.storage.local.set({readerToken: token});
      else sessionStorage.setItem('readerToken', token);
    }
    $('settings-status').textContent = '已连接。以后打开侧栏即可使用。';
    $('manual-connection').open = false;
    if (session.current) await poll(session.current.id, session.epoch, true);
  } catch (e) {
    if (save) token = previousToken;
    $('settings-status').textContent = e.message;
    $('settings-status').classList.add('error');
    if (restart && token) {
      try { health = await request('/api/health'); } catch {}
    }
    updateButtons();
  }
}

$('reconnect').onclick = () => reconnect();
$('save-settings').onclick = () => reconnect(true);
$('restart-helper').onclick = () => reconnect(false, true);
$('connection-setup').onclick = () => navigate('settings');

$('open-helper').onclick = async () => {
  try {
    const r = await chrome.runtime.sendMessage({type: 'open-helper'});
    if (r?.error) throw new Error(r.error);
  } catch (e) {
    $('settings-status').textContent = e.message;
    $('settings-status').classList.add('error');
  }
};

$('helper-extension-id').textContent = extensionMode ? chrome.runtime.id : '';
$('helper-controls').hidden = !extensionMode;
$('refresh-jobs').onclick = refreshJobs;
$('job-search').oninput = renderLibrary;
if ($('library-platform')) $('library-platform').onchange = renderLibrary;

document.querySelectorAll('[data-view]').forEach(button => {
  button.onclick = () => selectView(button.dataset.view);
  button.onkeydown = e => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      const view = e.key === 'Home' ? 'transcript' : e.key === 'End' ? 'summary' : button.dataset.view === 'transcript' ? 'summary' : 'transcript';
      selectView(view);
      $(view + '-tab').focus();
    }
  };
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && currentPage === 'settings') navigate(previousPage);
});

async function savePreferences() {
  const preferences = {
    fontSize: $('font-size').value,
    theme: $('theme').value,
    summaryStyle: $('summary-style')?.value || 'detailed',
    asrLanguage: $('asr-language')?.value || 'auto',
  };
  applyPreferences(preferences);
  if (extensionMode) await chrome.storage.local.set({readerPreferences: preferences});
  else localStorage.setItem('readerPreferences', JSON.stringify(preferences));
}

function applyPreferences(p = {}) {
  const font = ['14', '16', '18'].includes(p.fontSize) ? p.fontSize : '16';
  const theme = p.theme === 'light' ? 'light' : 'dark';
  const style = ['detailed', 'concise', 'outline'].includes(p.summaryStyle) ? p.summaryStyle : 'detailed';
  const lang = ['auto', 'zh', 'en', 'ja', 'yue'].includes(p.asrLanguage) ? p.asrLanguage : 'auto';
  $('font-size').value = font;
  $('theme').value = theme;
  if ($('summary-style')) $('summary-style').value = style;
  if ($('asr-language')) $('asr-language').value = lang;
  document.documentElement.style.setProperty('--reader-size', font + 'px');
  document.documentElement.dataset.theme = theme;
}

$('font-size').onchange = $('theme').onchange = savePreferences;
if ($('summary-style')) $('summary-style').onchange = savePreferences;
if ($('asr-language')) $('asr-language').onchange = savePreferences;

function configStatus(text, error = false) {
  $('summary-config-status').textContent = text;
  $('summary-config-status').classList.toggle('error', error);
}

let lastFocusedExportInput = 'export-transcript-dir';

function syncExportSplitVisibility() {
  const split = $('export-split')?.checked === true;
  if ($('export-single-fields')) $('export-single-fields').hidden = split;
  if ($('export-split-fields')) $('export-split-fields').hidden = !split;
}

if ($('export-split')) {
  $('export-split').onchange = () => {
    syncExportSplitVisibility();
    configDirty = true;
    configStatus('有未保存的更改');
  };
}
if ($('export-transcript-dir')) {
  $('export-transcript-dir').onfocus = () => { lastFocusedExportInput = 'export-transcript-dir'; };
}
if ($('export-summary-dir')) {
  $('export-summary-dir').onfocus = () => { lastFocusedExportInput = 'export-summary-dir'; };
}

function fillSummarySettings(c) {
  summaryConfig = c;
  configDirty = false;
  $('summary-enabled').checked = !!c.enabled;
  const prov = c.apiUrl ? c.provider : 'ark';
  $('summary-provider').value = ['ark', 'local', 'custom'].includes(prov) ? prov : 'custom';
  $('summary-url').value = c.apiUrl || ($('summary-provider').value === 'local' ? LOCAL_DEFAULT_BASE : ARK_BASE);
  $('summary-model').value = c.model || ($('summary-provider').value === 'ark' ? ARK_DEFAULT_MODEL : '');
  $('summary-key').value = '';
  $('summary-key').placeholder = c.hasKey ? '已保存；留空保留原密钥' : '粘贴 API Key（本机模型可留空）';
  $('key-hint').textContent = c.hasKey ? '密钥已保存在本机。更改接口地址时需重新填写。' : '只保存在这台电脑的本机服务中。';
  $('clear-summary-key').hidden = !c.hasKey;
  if ($('summary-chunked')) $('summary-chunked').checked = !!c.allowChunkedSummary;
  if ($('export-split')) $('export-split').checked = !!c.exportSplit;
  if ($('export-dir')) $('export-dir').value = c.exportDir || '';
  if ($('export-transcript-dir')) $('export-transcript-dir').value = c.exportTranscriptDir || '';
  if ($('export-summary-dir')) $('export-summary-dir').value = c.exportSummaryDir || '';
  if ($('video-download-dir')) {
    $('video-download-dir').value = c.videoDownloadDir || '';
    if (c.defaultVideoDownloadDir) {
      $('video-download-dir').placeholder = `默认：${c.defaultVideoDownloadDir}`;
    }
  }
  syncExportSplitVisibility();
}

async function loadObsidianVaults() {
  const container = $('obsidian-vaults');
  if (!token || !container) return;
  try {
    const res = await request('/api/obsidian-vaults');
    const vaults = Array.isArray(res?.vaults) ? res.vaults : [];
    container.replaceChildren();
    if (!vaults.length) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    for (const v of vaults) {
      const options = v.suggestedDir && v.suggestedDir !== v.path
        ? [
            {label: `Obsidian · ${v.name}/Clippings`, dir: v.suggestedDir},
            {label: `Obsidian · ${v.name}`, dir: v.path},
          ]
        : [{label: `Obsidian · ${v.name}`, dir: v.path}];
      for (const opt of options) {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'vault-pill';
        pill.textContent = opt.label;
        pill.title = opt.dir;
        pill.onclick = () => {
          const isSplit = $('export-split')?.checked === true;
          const targetId = isSplit ? lastFocusedExportInput : 'export-dir';
          if ($(targetId)) $(targetId).value = opt.dir;
          configDirty = true;
          configStatus(`已填入${isSplit ? (targetId === 'export-summary-dir' ? '摘要' : '文字稿') : ''}目录，请点击“保存配置”生效。`);
        };
        container.append(pill);
      }
    }
  } catch {
    container.hidden = true;
  }
}

async function loadSummarySettings() {
  if (!token) return;
  try {
    const c = await request('/api/summary-config');
    if (!configDirty && !configBusy) fillSummarySettings(c);
  } catch (e) {
    configStatus(e.code === 404 ? '请重新启动本机服务，以使用模型配置功能。' : e.message, true);
  }
}

function bindFolderPicker(btnId, inputId, prompt = '') {
  const btn = $(btnId);
  if (!btn) return;
  btn.onclick = async () => {
    if (!token || configBusy) return;
    btn.disabled = true;
    configStatus('正在打开系统文件夹选择器…');
    try {
      const res = await request('/api/pick-folder', prompt ? {prompt} : {}, 125000);
      if (res?.ok && res.path) {
        if ($(inputId)) $(inputId).value = res.path;
        configDirty = true;
        configStatus('已选择文件夹，请点击“保存配置”生效。');
      } else if (res?.cancelled) {
        configStatus(configDirty ? '有未保存的更改' : '');
      } else {
        configStatus(res?.error || '未能选择文件夹。', true);
      }
    } catch (e) {
      configStatus(e.message, true);
    } finally {
      btn.disabled = false;
    }
  };
}

bindFolderPicker('pick-export-dir', 'export-dir');
bindFolderPicker('pick-export-transcript-dir', 'export-transcript-dir');
bindFolderPicker('pick-export-summary-dir', 'export-summary-dir');
bindFolderPicker('pick-video-download-dir', 'video-download-dir', '选择影读视频下载文件夹');

function draftSummarySettings() {
  return {
    enabled: $('summary-enabled').checked,
    provider: $('summary-provider').value,
    apiUrl: $('summary-url').value.trim(),
    model: $('summary-model').value.trim(),
    apiKey: $('summary-key').value.trim(),
    allowChunkedSummary: $('summary-chunked')?.checked === true,
    exportSplit: $('export-split')?.checked === true,
    exportDir: $('export-dir')?.value?.trim() || '',
    exportTranscriptDir: $('export-transcript-dir')?.value?.trim() || '',
    exportSummaryDir: $('export-summary-dir')?.value?.trim() || '',
    videoDownloadDir: $('video-download-dir')?.value?.trim() || '',
  };
}

function setConfigBusy(busy) {
  configBusy = busy;
  for (const el of $('summary-config-form').elements) el.disabled = busy;
}

$('summary-config-form').oninput = () => {
  configDirty = true;
  configStatus('有未保存的更改');
};

$('summary-provider').onchange = () => {
  configDirty = true;
  const prov = $('summary-provider').value;
  if (prov === 'ark') {
    $('summary-url').value = ARK_BASE;
    if (!$('summary-model').value.trim()) $('summary-model').value = ARK_DEFAULT_MODEL;
  } else if (prov === 'local') {
    $('summary-url').value = LOCAL_DEFAULT_BASE;
    if ($('summary-model').value.trim() === ARK_DEFAULT_MODEL) $('summary-model').value = '';
  }
  configStatus('有未保存的更改');
};

$('summary-config-form').onsubmit = async e => {
  e.preventDefault();
  if (configBusy) return;
  const draft = draftSummarySettings();
  setConfigBusy(true);
  configStatus('正在保存…');
  try {
    const c = await request('/api/summary-config', draft);
    fillSummarySettings(c);
    await connect();
    configStatus(c.enabled ? '已启用自动总结。新文字稿完成后自动生成；已有稿件返回阅读后补全。' : '已保存，AI 总结处于停用状态。');
  } catch (err) {
    configStatus(err.message, true);
  } finally {
    setConfigBusy(false);
  }
};

$('test-summary').onclick = async () => {
  if (configBusy) return;
  const draft = draftSummarySettings();
  setConfigBusy(true);
  configStatus('正在测试，最多等待 30 秒…');
  try {
    const r = await request('/api/summary-test', draft, 35000);
    configStatus(`连接成功 · ${r.model} · ${r.elapsedSeconds} 秒。${configDirty ? '配置尚未保存。' : ''}`);
  } catch (err) {
    configStatus(err.message, true);
  } finally {
    setConfigBusy(false);
  }
};

$('clear-summary-key').onclick = async () => {
  if (configBusy) return;
  setConfigBusy(true);
  try {
    const c = await request('/api/summary-config', {...draftSummarySettings(), enabled: false, apiKey: '', clearKey: true});
    fillSummarySettings(c);
    await connect();
    configStatus('已停用总结并清除本机保存的密钥。已开始的总结会继续完成。');
  } catch (err) {
    configStatus(err.message, true);
  } finally {
    setConfigBusy(false);
  }
};

$('configure-summary').onclick = () => {
  navigate('settings');
  $('summary-settings').scrollIntoView({block: 'start'});
};

let previewPreferences = {};
if (!extensionMode) {
  try {
    previewPreferences = JSON.parse(localStorage.getItem('readerPreferences') || '{}') || {};
  } catch {
    /* Recover a malformed local preference without losing access to saved work. */
  }
}

const stored = extensionMode
  ? await chrome.storage.local.get(['readerToken', 'readerPreferences'])
  : {readerToken: sessionStorage.getItem('readerToken') || '', readerPreferences: previewPreferences};
token = stored.readerToken || '';
$('token').value = extensionMode ? '' : token;
applyPreferences(stored.readerPreferences);
selectView('transcript');
setConnection(false);
updateButtons();

try {
  if (extensionMode || token) await connect();
  else {
    $('manual-connection').open = true;
    navigate('settings');
  }
} catch (e) {
  connectionError = e.message;
  $('settings-status').textContent = e.message;
  setConnection(false);
  updateButtons();
}

if (extensionMode) {
  await readCurrent();
  chrome.tabs.onActivated?.addListener(() => { void watchCurrent(); });
  chrome.tabs.onUpdated?.addListener((_tabId, info) => {
    if (info.status === 'complete' || info.url) void watchCurrent();
  });
  document.addEventListener('visibilitychange', () => {
    if (!isPageHidden() && currentPage === 'current' && !readingSaved) void watchCurrent();
  });
  // Lightweight fallback check for URL-less SPA swipe on Douyin feed.
  setInterval(() => {
    if (!isPageHidden() && currentPage === 'current' && !readingSaved) void watchCurrent();
  }, 1500);
} else {
  $('empty-read').textContent = '读取本机测试样本';
  $('read').textContent = '读取测试样本';
  status('预览使用已保存的测试样本。识别抖音、B 站或 YouTube 页面请使用扩展。');
}

setInterval(() => {
  if (isPageHidden()) return;
  const active = ['queued', 'running'].includes(jobState) || ['queued', 'running'].includes(summaryState);
  if (currentPage === 'library' || active) void refreshJobs();
}, 10000);

if (extensionMode) setInterval(automaticReconnect, 15000);

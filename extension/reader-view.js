import {platformLabel, platformOf, safeVideoUrl} from './platforms.js';
import {readingParagraphs, exportDocument, buildWebChatPrompt, displayTitle, transcriptBody, parseTimestampSeconds} from './reader.js';

const $ = id => document.getElementById(id);
const extensionMode = typeof chrome !== 'undefined' && !!chrome.runtime?.id;
const base = extensionMode ? 'http://127.0.0.1:8765' : location.origin;

const params = new URLSearchParams(location.search);
const jobId = params.get('id') || '';
const initialView = ['split', 'summary', 'transcript'].includes(params.get('view')) ? params.get('view') : 'split';
const sourceTabId = params.has('tabId') && /^\d+$/.test(params.get('tabId')) ? Number(params.get('tabId')) : null;

let token = '';
let health = null;
let currentJob = null;
let streamController = null;
let pollTimer = null;
let toastTimer = null;
let currentFont = 16;
let currentTheme = 'dark';
let summaryStyle = 'detailed';

function time(s = 0) {
  const sec = Math.max(0, Math.floor(s));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const r = sec % 60;
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${r.toString().padStart(2, '0')}`;
  return `${m.toString().padStart(2, '0')}:${r.toString().padStart(2, '0')}`;
}

function showToast(text, isError = false) {
  const el = $('rv-toast');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
}

function applyPreferences(prefs = {}) {
  const numeric = Number(prefs.fontSize);
  currentFont = Number.isFinite(numeric) && numeric >= 13 && numeric <= 24 ? numeric : 16;
  currentTheme = prefs.theme === 'light' ? 'light' : 'dark';
  summaryStyle = ['detailed', 'concise', 'outline'].includes(prefs.summaryStyle) ? prefs.summaryStyle : 'detailed';
  document.documentElement.style.setProperty('--reader-size', currentFont + 'px');
  document.documentElement.dataset.theme = currentTheme;
}

async function savePreferencePatch(patch) {
  let existing = {};
  if (extensionMode) {
    const res = await chrome.storage.local.get('readerPreferences').catch(() => ({}));
    existing = res?.readerPreferences || {};
    const next = {...existing, ...patch};
    await chrome.storage.local.set({readerPreferences: next}).catch(() => {});
    applyPreferences(next);
  } else {
    try { existing = JSON.parse(localStorage.getItem('readerPreferences') || '{}') || {}; } catch {}
    const next = {...existing, ...patch};
    localStorage.setItem('readerPreferences', JSON.stringify(next));
    applyPreferences(next);
  }
}

function setLayout(layout) {
  const valid = ['split', 'summary', 'transcript'].includes(layout) ? layout : 'split';
  $('rv-main').dataset.layout = valid;
  for (const btn of document.querySelectorAll('.rv-seg-btn')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.layout === valid));
  }
}

async function autoPair() {
  if (!extensionMode) return '';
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
    if (!resp.ok) return '';
    const data = await resp.json();
    if (data?.ok && typeof data.token === 'string' && data.token.length >= 20) {
      await chrome.storage.local.set({readerToken: data.token}).catch(() => {});
      return data.token;
    }
  } catch {}
  return '';
}

async function apiRequest(path, body = undefined, timeout = 15000) {
  if (!token) throw new Error('未连接到本机服务');
  const method = body === undefined ? 'GET' : 'POST';
  const resp = await fetch(base + path, {
    method,
    signal: AbortSignal.timeout(timeout),
    headers: {'Content-Type': 'application/json', 'X-Douyin-Reader-Token': token},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `请求失败（HTTP ${resp.status}）`);
  return data;
}

function seekVideo(seconds) {
  if (!extensionMode || !Number.isInteger(sourceTabId) || seconds == null) return;
  chrome.runtime.sendMessage({type: 'seek-video', tabId: sourceTabId, seconds}).catch(() => {});
}

function appendHighlightedText(container, text, query, onFirstMatch) {
  if (!query) {
    container.append(document.createTextNode(text));
    return 0;
  }
  const lowerText = text.toLocaleLowerCase();
  const lowerQuery = query.toLocaleLowerCase();
  let pos = 0;
  let count = 0;
  let idx;
  while ((idx = lowerText.indexOf(lowerQuery, pos)) >= 0) {
    if (idx > pos) container.append(document.createTextNode(text.slice(pos, idx)));
    const mark = document.createElement('mark');
    mark.textContent = text.slice(idx, idx + query.length);
    container.append(mark);
    if (count === 0 && onFirstMatch) onFirstMatch(mark);
    count++;
    pos = idx + query.length;
  }
  if (pos < text.length) container.append(document.createTextNode(text.slice(pos)));
  return count;
}

function appendFormatted(el, value, query, counter) {
  for (const part of String(value || '').split(/(`[^`\n]+`|\*\*[^*]+\*\*)/g)) {
    if (!part) continue;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      const strong = document.createElement('strong');
      counter.hits += appendHighlightedText(strong, part.slice(2, -2), query, m => { counter.first ||= m; });
      el.append(strong);
    } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      const code = document.createElement('code');
      counter.hits += appendHighlightedText(code, part.slice(1, -1), query, m => { counter.first ||= m; });
      el.append(code);
    } else {
      counter.hits += appendHighlightedText(el, part, query, m => { counter.first ||= m; });
    }
  }
}

function renderMarkdown(container, markdown, query, counter) {
  container.replaceChildren();
  let list = null;
  let listTag = null;
  let codeBlock = null;
  let codeLines = [];

  for (const line of String(markdown || '').split('\n')) {
    if (/^\s*```/.test(line)) {
      list = null;
      listTag = null;
      if (codeBlock) {
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        counter.hits += appendHighlightedText(code, codeLines.join('\n'), query, m => { counter.first ||= m; });
        pre.append(code);
        container.append(pre);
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
      const el = document.createElement(heading[1].length <= 2 ? 'h3' : 'h4');
      appendFormatted(el, heading[2], query, counter);
      container.append(el);
    } else if (ordered || bullet) {
      const tag = ordered ? 'ol' : 'ul';
      if (!list || listTag !== tag) {
        list = document.createElement(tag);
        listTag = tag;
        container.append(list);
      }
      const li = document.createElement('li');
      appendFormatted(li, (ordered || bullet)[1], query, counter);
      list.append(li);
    } else if (quote) {
      list = null;
      listTag = null;
      const bq = document.createElement('blockquote');
      appendFormatted(bq, quote[1], query, counter);
      container.append(bq);
    } else {
      list = null;
      listTag = null;
      const p = document.createElement('p');
      appendFormatted(p, line, query, counter);
      container.append(p);
    }
  }
  if (codeBlock && codeLines.length) {
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    counter.hits += appendHighlightedText(code, codeLines.join('\n'), query, m => { counter.first ||= m; });
    pre.append(code);
    container.append(pre);
  }
}

function renderTranscript(container, rawText, query, counter) {
  container.replaceChildren();
  for (const part of readingParagraphs(transcriptBody(String(rawText || '')))) {
    const p = document.createElement('p');
    const cueSpeaker = part.match(/^(\[\d{2,}:\d{2}(?::\d{2})?\])\s+\*\*([^*]+):\*\*\s*/);
    const cuePlain = !cueSpeaker && part.match(/^(\[\d{2,}:\d{2}(?::\d{2})?\])\s+/);
    const match = cueSpeaker || cuePlain;
    if (match) {
      const stamp = match[1];
      const sec = parseTimestampSeconds(stamp);
      const row = document.createElement('span');
      row.className = 'rv-cue-row';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rv-cue-time';
      btn.textContent = stamp;
      btn.title = Number.isInteger(sourceTabId) ? '点击跳转到视频该时间点' : stamp;
      btn.disabled = !Number.isInteger(sourceTabId);
      btn.onclick = () => seekVideo(sec);
      row.append(btn);
      if (cueSpeaker) {
        const label = document.createElement('span');
        label.className = 'rv-cue-label';
        label.textContent = cueSpeaker[2].replace(/^Speaker (\d+)$/, '说话人 $1');
        row.append(label);
      }
      p.append(row);
      counter.hits += appendHighlightedText(p, part.slice(match[0].length), query, m => { counter.first ||= m; });
    } else {
      counter.hits += appendHighlightedText(p, part, query, m => { counter.first ||= m; });
    }
    container.append(p);
  }
}

function renderContent(scrollToFirst = false) {
  if (!currentJob) return;
  const query = $('rv-search').value.trim();
  const counter = {hits: 0, first: null};

  const summaryText = currentJob.summary || '';
  if (summaryText) {
    $('rv-summary-empty').hidden = true;
    renderMarkdown($('rv-summary'), summaryText, query, counter);
  } else {
    $('rv-summary').replaceChildren();
    $('rv-summary-empty').hidden = false;
    $('rv-summary-empty').textContent = currentJob.summaryState === 'running'
      ? '正在流式生成 AI 摘要…'
      : currentJob.summaryState === 'error'
      ? `摘要失败：${currentJob.summaryError || '请稍后重试'}`
      : '暂无 AI 摘要。';
  }

  const rawTranscript = currentJob.state === 'done' ? currentJob.transcript : currentJob.partialTranscript || '';
  if (rawTranscript) {
    $('rv-transcript-empty').hidden = true;
    renderTranscript($('rv-transcript'), rawTranscript, query, counter);
  } else {
    $('rv-transcript').replaceChildren();
    $('rv-transcript-empty').hidden = false;
    $('rv-transcript-empty').textContent = currentJob.state === 'error'
      ? `转写失败：${currentJob.error || '请返回侧栏重试'}`
      : '暂无文字稿内容。';
  }

  $('rv-search-count').textContent = query ? `${counter.hits} 处` : '';
  if (scrollToFirst && counter.first) {
    counter.first.scrollIntoView({behavior: 'smooth', block: 'center'});
  }
}

function renderJob(job) {
  currentJob = job;
  const titleText = displayTitle(job.title);
  document.title = `${titleText} · 影读`;
  $('rv-title').textContent = titleText;

  const fullText = job.state === 'done' ? job.transcript || '' : job.partialTranscript || '';
  const charCount = fullText ? Array.from(fullText).length : 0;
  const plat = platformOf(job);
  $('rv-meta').textContent = [
    platformLabel(job),
    plat === 'bilibili' && job.part ? `P${job.part}` : '',
    job.author,
    job.duration ? time(job.duration) : '',
    charCount ? `${charCount.toLocaleString('zh-CN')} 字符` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const safeUrl = safeVideoUrl(job.url);
  if (safeUrl) {
    $('rv-source').href = safeUrl;
    $('rv-source').hidden = false;
  } else {
    $('rv-source').hidden = true;
  }

  const pill = $('rv-summary-pill');
  if (job.summaryState === 'running' || job.summaryState === 'queued') {
    pill.hidden = false;
    pill.className = 'rv-pill running';
    pill.textContent = job.summaryState === 'queued' ? '排队中' : '生成中…';
  } else if (job.summaryState === 'error') {
    pill.hidden = false;
    pill.className = 'rv-pill error';
    pill.textContent = '失败';
  } else {
    pill.hidden = true;
  }

  const tag = $('rv-transcript-tag');
  if (fullText) {
    tag.hidden = false;
    tag.textContent = job.transcriptSource === 'subtitle' ? '字幕' : '本机转写';
  } else {
    tag.hidden = true;
  }

  const hasSummary = job.summaryState === 'done' && !!job.summary;
  const hasTranscript = job.state === 'done' && !!job.transcript;
  const summaryBusy = ['queued', 'running'].includes(job.summaryState);

  $('rv-copy-summary').disabled = !hasSummary;
  $('rv-copy-transcript').disabled = !hasTranscript;
  $('rv-obsidian').disabled = !hasTranscript;
  $('rv-download').disabled = !hasTranscript;

  if ($('rv-copy-ai')) {
    $('rv-copy-ai').hidden = !!health?.summaryConfigured || hasSummary;
    $('rv-copy-ai').disabled = !hasTranscript;
  }
  if ($('rv-regenerate')) {
    $('rv-regenerate').hidden = !health?.summaryConfigured;
    $('rv-regenerate').disabled = !hasTranscript || summaryBusy;
    $('rv-regenerate').textContent = hasSummary ? '重新总结' : '生成总结';
  }

  if (job.nativeSummary) {
    $('rv-native-summary').hidden = false;
    $('rv-native-summary-text').textContent = job.nativeSummary;
  } else {
    $('rv-native-summary').hidden = true;
  }

  $('rv-chapters').replaceChildren();
  if (job.chapters?.length) {
    $('rv-native-chapters').hidden = false;
    for (const c of job.chapters) {
      const div = document.createElement('div');
      div.className = 'rv-chapter';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rv-cue-time';
      btn.textContent = time(c.start);
      btn.disabled = !Number.isInteger(sourceTabId);
      btn.onclick = () => seekVideo(c.start);
      const strong = document.createElement('strong');
      strong.textContent = ' ' + c.title;
      div.append(btn, strong);
      if (c.detail) {
        const p = document.createElement('p');
        p.textContent = c.detail;
        div.append(p);
      }
      $('rv-chapters').append(div);
    }
  } else {
    $('rv-native-chapters').hidden = true;
  }

  renderContent(false);
}

async function subscribeStream() {
  if (!token || !jobId || typeof ReadableStream === 'undefined') return;
  streamController?.abort();
  const controller = new AbortController();
  streamController = controller;
  try {
    const resp = await fetch(base + '/api/jobs/' + encodeURIComponent(jobId) + '/stream', {
      headers: {'X-Douyin-Reader-Token': token},
      signal: controller.signal,
    });
    if (!resp.ok || !resp.body?.getReader) return;
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, {stream: true});
      let sep;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let evName = 'message';
        const dataLines = [];
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) evName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) continue;
        let payload;
        try { payload = JSON.parse(dataLines.join('\n')); } catch { continue; }
        if (['snapshot', 'done', 'error', 'cancelled'].includes(evName)) {
          renderJob(payload);
        } else if (evName === 'segment' && currentJob) {
          renderJob({...currentJob, partialTranscript: payload.partialTranscript, message: payload.message});
        } else if (evName === 'summary_delta' && currentJob) {
          renderJob({...currentJob, summaryState: 'running', summary: payload.summary});
        }
      }
    }
  } catch {}
}

async function init() {
  setLayout(initialView);

  if (extensionMode) {
    const stored = await chrome.storage.local.get(['readerToken', 'readerPreferences']).catch(() => ({}));
    token = stored.readerToken || (await autoPair());
    applyPreferences(stored.readerPreferences);
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes.readerPreferences?.newValue) {
        applyPreferences(changes.readerPreferences.newValue);
      }
    });
  } else {
    token = sessionStorage.getItem('readerToken') || '';
    try { applyPreferences(JSON.parse(localStorage.getItem('readerPreferences') || '{}') || {}); } catch {}
  }

  if (!jobId) {
    $('rv-title').textContent = '未指定视频稿件';
    $('rv-summary-empty').hidden = false;
    $('rv-transcript-empty').hidden = false;
    return;
  }

  try {
    health = await apiRequest('/api/health').catch(() => null);
    let job = await apiRequest('/api/jobs/' + encodeURIComponent(jobId));
    renderJob(job);
    if (['queued', 'running'].includes(job.state) || ['queued', 'running'].includes(job.summaryState)) {
      void subscribeStream();
      pollTimer = setInterval(async () => {
        try {
          const latest = await apiRequest('/api/jobs/' + encodeURIComponent(jobId));
          renderJob(latest);
          if (!['queued', 'running'].includes(latest.state) && !['queued', 'running'].includes(latest.summaryState)) {
            clearInterval(pollTimer);
          }
        } catch {}
      }, 2500);
    }
  } catch (e) {
    $('rv-title').textContent = '无法加载稿件';
    showToast(e.message || '请先确认本机服务正在运行', true);
  }
}

for (const btn of document.querySelectorAll('.rv-seg-btn')) {
  btn.onclick = () => setLayout(btn.dataset.layout);
}

$('rv-search').oninput = () => renderContent(false);
$('rv-search').onkeydown = e => {
  if (e.key === 'Enter') renderContent(true);
  if (e.key === 'Escape') {
    $('rv-search').value = '';
    renderContent(false);
  }
};

document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    $('rv-search').focus();
    $('rv-search').select();
  }
});

$('rv-font-dec').onclick = () => savePreferencePatch({fontSize: String(Math.max(13, currentFont - 1))});
$('rv-font-inc').onclick = () => savePreferencePatch({fontSize: String(Math.min(24, currentFont + 1))});
$('rv-theme').onclick = () => savePreferencePatch({theme: currentTheme === 'dark' ? 'light' : 'dark'});

$('rv-copy-summary').onclick = async () => {
  if (!currentJob?.summary) return;
  try {
    await navigator.clipboard.writeText(currentJob.summary);
    showToast('已复制 AI 摘要');
  } catch {
    showToast('复制失败，请检查剪贴板权限', true);
  }
};

$('rv-copy-transcript').onclick = async () => {
  if (!currentJob?.transcript) return;
  try {
    await navigator.clipboard.writeText(currentJob.transcript);
    showToast('已复制完整文字稿');
  } catch {
    showToast('复制失败，请检查剪贴板权限', true);
  }
};

$('rv-copy-ai').onclick = async () => {
  if (!currentJob?.transcript) return;
  try {
    await navigator.clipboard.writeText(buildWebChatPrompt(currentJob, currentJob.transcript));
    showToast('已复制提示词与全文，可粘贴到网页 AI');
  } catch {
    showToast('复制失败', true);
  }
};

$('rv-regenerate').onclick = async () => {
  if (!currentJob?.transcript) return;
  $('rv-regenerate').disabled = true;
  try {
    const job = await apiRequest('/api/summarize', {
      id: currentJob.id,
      configRevision: health?.summaryRevision,
      automatic: false,
      force: currentJob.summaryState === 'done',
      style: summaryStyle,
    });
    renderJob(job);
    void subscribeStream();
    showToast('已开始重新总结');
  } catch (e) {
    showToast(e.message || '提交总结失败', true);
    $('rv-regenerate').disabled = false;
  }
};

$('rv-obsidian').onclick = async () => {
  if (!currentJob?.transcript) return;
  $('rv-obsidian').disabled = true;
  try {
    const res = await apiRequest('/api/jobs/' + encodeURIComponent(currentJob.id) + '/export-obsidian', {});
    if (res.split && res.files?.length === 2) {
      showToast('已分别保存到 Obsidian（文字稿 + 摘要）');
    } else {
      showToast(`已保存到 Obsidian：${res.filename}`);
    }
  } catch (e) {
    showToast(e.message || '导出到 Obsidian 失败', true);
  } finally {
    $('rv-obsidian').disabled = false;
  }
};

$('rv-download').onclick = () => {
  if (!currentJob?.transcript) return;
  try {
    const content = currentJob.summaryState === 'done' && currentJob.summary ? 'both' : 'transcript';
    const result = exportDocument(currentJob, currentJob, content, 'md');
    const url = URL.createObjectURL(new Blob([result.text], {type: result.mime}));
    const a = document.createElement('a');
    a.href = url;
    a.download = result.filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    showToast('已开始下载 Markdown 文件');
  } catch (e) {
    showToast(e.message || '导出失败', true);
  }
};

function setupAutoHideScrollbars() {
  for (const el of document.querySelectorAll('.rv-pane-scroll')) {
    let hideTimer = null;
    let pressing = false;
    const show = () => {
      el.classList.add('is-scrolling');
      clearTimeout(hideTimer);
      if (!pressing) {
        hideTimer = setTimeout(() => el.classList.remove('is-scrolling'), 900);
      }
    };
    el.addEventListener('scroll', show, {passive: true});
    el.addEventListener('pointerdown', () => {
      pressing = true;
      show();
    });
    window.addEventListener('pointerup', () => {
      if (!pressing) return;
      pressing = false;
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => el.classList.remove('is-scrolling'), 900);
    });
  }
}

void init();
setupAutoHideScrollbars();

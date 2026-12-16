import {platformLabel, platformOf} from './platforms.js';

// Visual paragraphs only: preserve every original character and timestamp.
export function readingParagraphs(text, target = 240) {
  const out = [];
  for (const block of text.split(/(\n\s*\n)/)) {
    if (!block) continue;
    if (!block.trim()) {
      if (out.length) out[out.length - 1] += block;
      else out.push(block);
      continue;
    }
    const sentences = block.match(/[^。！？.!?]*[。！？.!?]+[”’"']*|[^。！？.!?]+$/g) || [block];
    let paragraph = '';
    for (const sentence of sentences) {
      if (paragraph.length >= target) {
        out.push(paragraph);
        paragraph = '';
      }
      paragraph += sentence;
    }
    if (paragraph) out.push(paragraph);
  }
  return out;
}

export class ReadingSession {
  epoch = 0;
  current = null;
  select(video) {
    this.current = video;
    return ++this.epoch;
  }
  accepts(epoch, id) {
    return this.epoch === epoch && this.current?.id === id;
  }
}

export function transcriptMarkdown(video, transcript) {
  return `# ${video.title}\n\n来源：${video.url}\n视频编号：${video.id}\n\n原始语音转写，未人工校对。\n\n${transcript}`;
}

export function sanitizeSummaryMarkdown(markdown = '') {
  // Neutralize raw HTML tags and remote image tracking pixels from untrusted LLM output.
  return String(markdown || '')
    .replace(/!\[([^\]]*)\]\((https?:\/\/[^)]+)\)/gi, '[图片: $1]')
    .replace(/<\/?(?:script|iframe|object|embed|style|link|meta|img|svg|a)\b[^>]*>/gi, '');
}

export function exportDocument(video, job, content = 'both', format = 'md') {
  if (!video || video.id !== job?.id) throw new Error('视频已切换，请重新选择要导出的稿件。');
  if (!['transcript', 'summary', 'both'].includes(content) || !['md', 'txt'].includes(format)) throw new Error('导出选项无效。');
  if (content !== 'summary' && (job.state !== 'done' || !job.transcript)) throw new Error('文字稿完成后才能导出。');
  if (content !== 'transcript' && (job.summaryState !== 'done' || !job.summary)) throw new Error('AI 总结尚未完成，可以先单独导出文字稿。');

  const platform = platformOf(video);
  const bili = platform === 'bilibili';
  const oneLine = text => String(text || '').replace(/[\r\n]+/g, ' ');
  const label = {transcript: '文字稿', summary: 'AI总结', both: '文字稿与AI总结'}[content];
  const platformName = platform === 'bilibili' ? '哔哩哔哩' : platformLabel(video);
  const metadata = [
    `平台：${platformName}`,
    `作者：${oneLine(video.author || job.author) || '未提供'}`,
    `来源：${video.url || job.url}`,
    `视频编号：${video.id}`,
  ];
  if (bili) {
    const partNum = video.part || job.part || 1;
    const partTitle = oneLine(video.partTitle || job.partTitle);
    metadata.push(partTitle ? `分 P：P${partNum} · ${partTitle}` : `分 P：P${partNum}`);
  }
  const sections = [`# ${oneLine(video.title || job.title)}`, metadata.join('\n')];
  if (content !== 'transcript') {
    const cleanSummary = sanitizeSummaryMarkdown(job.summary);
    sections.push(`## AI 全文总结\n\n根据完整文字稿生成，可能存在理解偏差。\n模型：${oneLine(job.summaryModel) || '未记录'}\n\n${cleanSummary}`);
  }
  if (content !== 'summary') {
    const note = job.transcriptSource === 'subtitle' ? '提取自视频字幕。' : '原始语音转写，未人工校对。';
    sections.push(`## 完整文字稿\n\n${note}\n\n${job.transcript}`);
  }
  let text = sections.join('\n\n') + '\n';
  if (format === 'txt') {
    text = text
      .replace(/^```[^\n]*\n?/gm, '')
      .replace(/^#{1,6} /gm, '')
      .replace(/^>\s?/gm, '')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1');
  }
  const title =
    Array.from(oneLine(video.title || job.title).replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/g, ''))
      .slice(0, 40)
      .join('') || '视频';
  const filePrefix = platform === 'bilibili' ? 'B站' : platformLabel(video);
  return {
    text,
    filename: `${filePrefix}-${title}-${video.id}-${label}.${format}`,
    mime: `text/${format === 'md' ? 'markdown' : 'plain'};charset=utf-8`,
  };
}

export function buildWebChatPrompt(video, transcript) {
  const title = String(video?.title || '视频').replace(/[\r\n]+/g, ' ');
  const url = video?.url || '';
  const body = transcriptBody(String(transcript || ''));
  return [
    `请根据以下视频文字稿，用简体中文整理一份结构化详细总结（包含核心结论、详细要点、方法步骤、关键细节与限制，并保留重要时间戳）。`,
    `标题：${title}`,
    url ? `来源：${url}` : '',
    '',
    '--- 文字稿正文 ---',
    body,
  ]
    .filter(line => line !== null && line !== undefined)
    .join('\n');
}

// Compact presentation only. Full descriptions and original exports stay intact.
export function displayTitle(description = '') {
  const raw = String(description || '').trim();
  const partMatch = raw.match(/(\s+·\s+P\d+(?:\s+.*)?)$/);
  const suffix = partMatch ? partMatch[1] : '';
  const main = partMatch ? raw.slice(0, -suffix.length) : raw;
  const line = main.split('\n')[0].split(/\s+#/)[0];
  const sentence = line.match(/^.*?[。！？!?](?:[”」》"])?(?=\s|$)/u)?.[0] || line;
  const combined = (sentence || '视频') + suffix;
  const chars = Array.from(combined);
  if (chars.length <= 64) return chars.join('');
  if (suffix) {
    const suffixChars = Array.from(suffix);
    const keep = Math.max(12, 64 - suffixChars.length - 1);
    return Array.from(sentence || '视频').slice(0, keep).join('') + '…' + suffix;
  }
  return chars.slice(0, 64).join('') + '…';
}

export function transcriptBody(raw) {
  // BaoCut Markdown repeats the full source title before this fixed heading.
  // Strip only that generated document header in the reading view, never export.
  const marker = '\n\n## Transcript\n\n';
  const at = raw.indexOf(marker);
  return raw.startsWith('# ') && at >= 0 && at < 2500 ? raw.slice(at + marker.length) : raw;
}

export function jobPhase(job, preparing = false) {
  if (preparing) return {step: -1, label: '正在准备视频'};
  if (job?.state === 'queued') return {step: -1, label: '等待前一个任务完成'};
  if (job?.state !== 'running') return null;
  if (/保存/.test(job.message || '')) return {step: 2, label: '正在保存全文'};
  if (/转写|说话人|流式|模型/.test(job.message || '')) return {step: 1, label: '正在识别语音'};
  return {step: 0, label: '正在获取音频'};
}

export function readableError(message = '') {
  return /No speech detected/i.test(message)
    ? '没有识别到可用的人声。请确认原视频包含讲话，再尝试转写。'
    : message;
}

export function parseTimestampSeconds(stamp = '') {
  const clean = String(stamp || '').replace(/^\[|\]$/g, '');
  const parts = clean.split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

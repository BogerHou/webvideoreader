// Visual paragraphs only: preserve every original character and timestamp.
export function readingParagraphs(text, target = 240) {
  const out = [];
  for (const block of text.split(/(\n\s*\n)/)) {
    if (!block) continue;
    if (!block.trim()) { if (out.length) out[out.length - 1] += block; else out.push(block); continue; }
    const sentences = block.match(/[^。！？.!?]*[。！？.!?]+[”’"']*|[^。！？.!?]+$/g) || [block];
    let paragraph = '';
    for (const sentence of sentences) {
      if (paragraph.length >= target) { out.push(paragraph); paragraph = ''; }
      paragraph += sentence;
    }
    if (paragraph) out.push(paragraph);
  }
  return out;
}

export class ReadingSession {
  epoch = 0;
  current = null;
  select(video) { this.current = video; return ++this.epoch; }
  accepts(epoch, id) { return this.epoch === epoch && this.current?.id === id; }
}

export function transcriptMarkdown(video, transcript) {
  return `# ${video.title}\n\n来源：${video.url}\n视频编号：${video.id}\n\n原始语音转写，未人工校对。\n\n${transcript}`;
}

// Compact presentation only. Full descriptions and original exports stay intact.
export function displayTitle(description = '') {
  const line = String(description).trim().split('\n')[0].split(/\s+#/)[0];
  const sentence = line.match(/^.*?[。！？!?](?:[”」》"])?(?=\s|$)/u)?.[0] || line;
  const chars = Array.from(sentence || '抖音视频');
  return chars.length > 64 ? chars.slice(0, 64).join('') + '…' : chars.join('');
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
  if (/转写|说话人/.test(job.message || '')) return {step: 1, label: '正在识别语音'};
  return {step: 0, label: '正在获取音频'};
}

export function readableError(message = '') {
  return /No speech detected/i.test(message)
    ? '没有识别到可用的人声。请确认原视频包含讲话，再尝试转写。'
    : message;
}

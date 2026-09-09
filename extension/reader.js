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

export function exportDocument(video, job, content = 'both', format = 'md') {
  if (!video || video.id !== job?.id) throw new Error('视频已切换，请重新选择要导出的稿件。');
  if (!['transcript', 'summary', 'both'].includes(content) || !['md', 'txt'].includes(format)) throw new Error('导出选项无效。');
  if (content !== 'summary' && (job.state !== 'done' || !job.transcript)) throw new Error('文字稿完成后才能导出。');
  if (content !== 'transcript' && (job.summaryState !== 'done' || !job.summary)) throw new Error('AI 总结尚未完成，可以先单独导出文字稿。');
  const bili = video.platform === 'bilibili' || video.id.startsWith('bili_');
  const oneLine = text => String(text || '').replace(/[\r\n]+/g, ' ');
  const label = {transcript:'文字稿', summary:'AI总结', both:'文字稿与AI总结'}[content];
  const metadata = [`平台：${bili ? '哔哩哔哩' : '抖音'}`, `作者：${oneLine(video.author || job.author) || '未提供'}`, `来源：${video.url || job.url}`, `视频编号：${video.id}`];
  if (bili) metadata.push(`分 P：P${video.part || job.part} · ${oneLine(video.partTitle || job.partTitle)}`);
  const sections = [`# ${oneLine(video.title || job.title)}`, metadata.join('\n')];
  if (content !== 'transcript') sections.push(`## AI 全文总结\n\n根据完整文字稿生成，可能存在理解偏差。\n模型：${oneLine(job.summaryModel) || '未记录'}\n\n${job.summary}`);
  if (content !== 'summary') sections.push(`## 完整文字稿\n\n原始语音转写，未人工校对。\n\n${job.transcript}`);
  let text = sections.join('\n\n') + '\n';
  if (format === 'txt') text = text.replace(/^#{1,6} /gm, '').replace(/\*\*([^*\n]+)\*\*/g, '$1');
  const title = Array.from(oneLine(video.title || job.title).replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/g, '')).slice(0,40).join('') || '视频';
  return {text, filename:`${bili ? 'B站' : '抖音'}-${title}-${video.id}-${label}.${format}`, mime:`text/${format === 'md' ? 'markdown' : 'plain'};charset=utf-8`};
}

// Compact presentation only. Full descriptions and original exports stay intact.
export function displayTitle(description = '') {
  const line = String(description).trim().split('\n')[0].split(/\s+#/)[0];
  const sentence = line.match(/^.*?[。！？!?](?:[”」》"])?(?=\s|$)/u)?.[0] || line;
  const chars = Array.from(sentence || '视频');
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

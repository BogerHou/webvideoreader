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

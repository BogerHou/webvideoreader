import test from 'node:test';
import assert from 'node:assert/strict';
import {ReadingSession, readingParagraphs, transcriptMarkdown} from '../extension/reader.js';
test('切换 A→B→A 后旧转写和旧总结请求仍不能覆盖新一轮阅读',async()=>{
  const s=new ReadingSession(),a={id:'123'},b={id:'456'};
  const epoch=s.select(a);let resolve;const late=new Promise(r=>resolve=r);
  const render=late.then(job=>s.accepts(epoch,job.id)?job.transcript:null);
  s.select(b);s.select(a);resolve({id:'123',transcript:'过期请求'});
  assert.equal(await render,null);assert.equal(s.accepts(s.epoch,'456'),false);
});
test('长全文分段保留所有字符、时间戳与末尾，不截断或生成新时间',()=>{
  const raw='# 标题\n\n## Transcript\n\n[00:00] **Speaker 1:** '+('第一点：三个例子。第二点？！保持数字 8.0.78。\n'.repeat(250))+'END 最后一条限制。';
  const paragraphs=readingParagraphs(raw);
  assert.ok(paragraphs.length>10);assert.equal(paragraphs.join(''),raw);assert.ok(paragraphs.at(-1).endsWith('END 最后一条限制。'));
});
test('导出包含当前视频编号、来源、完整正文及末尾',()=>{
  const text='正文。\n\n最后一个观点。';const out=transcriptMarkdown({id:'123',title:'视频',url:'https://www.douyin.com/video/123'},text);
  assert.ok(out.includes('视频编号：123'));assert.ok(out.endsWith(text));assert.ok(out.includes('未人工校对'));
});

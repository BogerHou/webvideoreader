import test from 'node:test';
import assert from 'node:assert/strict';
import {ReadingSession, readingParagraphs, transcriptMarkdown, exportDocument, sanitizeSummaryMarkdown, buildWebChatPrompt, displayTitle, transcriptBody, jobPhase, readableError} from '../extension/reader.js';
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
test('长描述只压缩显示标题，原始描述和导出保留全文',()=>{
  const title='自由，可能是成年人最难的一课。 自由并不是想做什么就做什么。\n#个人成长';
  assert.equal(displayTitle(title),'自由，可能是成年人最难的一课。');
  const exported=transcriptMarkdown({title,id:'123',url:'https://www.douyin.com/video/123'},'完整正文');
  assert.ok(exported.includes(title));
  assert.equal(displayTitle('😀'.repeat(80)), '😀'.repeat(64)+'…');
  assert.equal(displayTitle(''), '视频');
});
test('阅读层去除已知导出标题，不删正文、时间标记或未知文档格式',()=>{
  const body='[00:00] **Speaker 1:** 开头。\n\n中间包含 # 标题和 ## Transcript 字样。\n最后一句。';
  const raw='# 描述第一行\n多行描述\n\n## Transcript\n\n'+body;
  assert.equal(transcriptBody(raw),body);
  assert.equal(readingParagraphs(transcriptBody(raw)).join(''),body);
  for(const other of [body,'# 普通文档\n\n## 正文\n重要内容','没有元数据的文本'])assert.equal(transcriptBody(other),other);
  assert.ok(transcriptMarkdown({title:'标题',id:'123',url:'链接'},raw).endsWith(raw));
});
test('进度只映射实际阶段，排队和准备状态不伪造识别进度，完成或失败后清除',()=>{
  assert.equal(jobPhase({state:'queued'}).step,-1);
  assert.equal(jobPhase(null,true).step,-1);
  assert.equal(jobPhase({state:'running',message:'正在获取完整音轨…'}).step,0);
  assert.equal(jobPhase({state:'running',message:'正在本机转写与区分说话人，可继续浏览抖音。'}).step,1);
  assert.equal(jobPhase({state:'running',message:'正在保存文字稿…'}).step,2);
  assert.equal(jobPhase({state:'done'}),null);
  assert.equal(jobPhase({state:'error'}),null);
});
test('无人声错误给出可操作的中文说明，其他故障保持原有原因',()=>{
  assert.match(readableError('No speech detected in the audio.'),/没有识别到可用的人声/);
  assert.equal(readableError('音轨下载失败，请重试。'),'音轨下载失败，请重试。');
});
test('displayTitle 保留 B 站分 P 后缀，导出清洗远程图片/HTML，支持生成免费网页 AI 提示词',()=>{
  assert.equal(displayTitle('太强了！ 实战教程 · P2 实践'),'太强了！ · P2 实践');
  const clean=sanitizeSummaryMarkdown('## 要点\n![track](https://evil.test/px.png)\n<script>alert(1)</script>正文');
  assert.ok(!clean.includes('https://evil.test'));assert.ok(!clean.includes('<script>'));assert.ok(clean.includes('[图片: track]'));
  const exp=exportDocument({id:'yt_dQw4w9WgXcQ',platform:'youtube',title:'YT Demo',url:'https://www.youtube.com/watch?v=dQw4w9WgXcQ'},{id:'yt_dQw4w9WgXcQ',state:'done',transcript:'[00:00] hello',transcriptSource:'subtitle',summaryState:'done',summary:'![px](https://evil.test/p.png)\n总结',summaryModel:'m'});
  assert.ok(!exp.text.includes('https://evil.test'));assert.match(exp.text,/提取自视频字幕/);
  const prompt=buildWebChatPrompt({title:'示例',url:'https://www.youtube.com/watch?v=dQw4w9WgXcQ'},'[00:01] 内容');
  assert.match(prompt,/文字稿正文/);assert.ok(prompt.includes('[00:01] 内容'));
});

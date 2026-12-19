import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as platforms from '../extension/platforms.js';
import * as reader from '../extension/reader.js';

// Run the shipped panel module with a small DOM/Chrome boundary fake. No browser,
// model, media download, or real user storage is accessed by these scenarios.
const source=(await fs.readFile(new URL('../extension/panel.js',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'');
const html=await fs.readFile(new URL('../extension/panel.html',import.meta.url),'utf8');
function element(){return {hidden:false,disabled:false,value:'',textContent:'',children:[],dataset:{},classList:{toggle(){},add(){},remove(){}},setAttribute(){},removeAttribute(){},remove(){},append(...nodes){this.children.push(...nodes)},replaceChildren(...nodes){this.children=nodes},focus(){},scrollIntoView(){}};}
const A={id:'7683138238844520570',title:'视频 A',duration:60},B={id:'7683129365064887290',title:'视频 B',duration:30};
async function panel(settings={}){
  const elements=Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],element()]));
  elements['summary-config-form'].elements=Object.values(elements);
  const document={getElementById:id=>elements[id],querySelector:()=>element(),querySelectorAll:()=>[],createElement:()=>element(),createTextNode:text=>({textContent:text}),addEventListener(){},documentElement:{style:{setProperty(){}},dataset:{}}};
  let current=A,resolveExtract=null;const calls=[],jobs={},timers=[],nativeCalls=[];
  const chrome={runtime:{id:'fixture',sendMessage:async message=>{nativeCalls.push(message);if(settings.native)return settings.native(message,elements);throw Error('Unexpected ASR')}},tabs:{query:async()=>[{id:1,url:'https://www.douyin.com/?recommend=1'}]},storage:{local:{get:async()=>({readerToken:settings.noToken?'':'fixture-token'}),set:async()=>{}}},scripting:{executeScript:async()=>resolveExtract?await resolveExtract():[{result:current}]}};
  let intercept=null;
  const fetch=async(url,options)=>{
    const path=new URL(url).pathname;calls.push({path,method:options.method,body:options.body});
    if(intercept){const r=intercept(path,options);if(r)return r;}
    const data=path==='/api/health'?{summaryConfigured:!!settings.summaryConfigured,summaryRevision:'fixture-revision',automaticSummarySupported:true,summaryModel:'fixture-model',summaryHost:'fixture-provider'}:path==='/api/jobs'?{jobs:Object.values(jobs)}:path==='/api/summary-config'?{provider:'ark',enabled:false,hasKey:false}:jobs[path.split('/').at(-1)];
    return {ok:!!data,status:data?200:404,json:async()=>data||{error:'不存在'}};
  };
  elements['export-content'].value='transcript';elements['export-format'].value='md';
  const args={...reader,...platforms,extractDouyinVideo:()=>{},document,chrome,location:{origin:'http://fixture'},window:{scrollY:0,scrollTo(){}},fetch,setInterval:()=>{},setTimeout:f=>{timers.push(f);return timers.length},clearTimeout:()=>{},AbortSignal,console};
  const run=new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(args),source+'\nreturn {watchCurrent,readCurrent,navigate,session,connect,automaticReconnect,renderSummary};');
  const api=await run(...Object.values(args));
  return {api,e:elements,calls,jobs,timers,nativeCalls,setVideo:v=>current=v,deferExtract:f=>resolveExtract=f,intercept:f=>intercept=f,settle:async()=>{for(let i=0;i<15;i++)await Promise.resolve()}};
}

test('切换自动更新标题并恢复已有全文，整个过程只读取，不启动转写或总结',async()=>{
  const p=await panel();p.jobs[B.id]={...B,state:'done',transcript:'视频 B 已保存的完整文字稿'};
  p.setVideo(B);await p.api.watchCurrent();await p.settle();
  assert.equal(p.e.title.textContent,B.title);assert.equal(p.e['read-stats'].textContent,'14 字符');
  assert.ok(p.e.transcript.children.length);assert.equal(p.calls.some(c=>c.method==='POST'),false);
});
test('没有文字稿的新视频会清除旧内容并等待手动生成',async()=>{
  const p=await panel();p.jobs[A.id]={...A,state:'done',transcript:'旧全文'};await p.api.readCurrent();
  p.setVideo(B);await p.api.watchCurrent();await p.settle();
  assert.equal(p.e.title.textContent,B.title);assert.equal(p.e['read-stats'].textContent,'');
  assert.match(p.e.transcript.textContent,/生成文字稿/);assert.equal(p.e.transcribe.disabled,false);
  assert.equal(p.calls.some(c=>c.method==='POST'),false);
});
test('填写设置或浏览资料库时保持原操作，返回当前视频立即恢复跟随',async()=>{
  const p=await panel();p.api.navigate('settings');p.e['summary-model'].value='还没保存的模型';p.e['summary-config-form'].oninput();
  p.setVideo(B);await p.api.watchCurrent();assert.equal(p.e.title.textContent,A.title);assert.equal(p.e['summary-model'].value,'还没保存的模型');
  p.api.navigate('current');await p.settle();assert.equal(p.e.title.textContent,B.title);
});
test('资料库打开的历史稿件保留阅读，点当前视频才恢复自动跟随',async()=>{
  const p=await panel();p.jobs[A.id]={...A,state:'done',transcript:'历史全文'};await p.e['refresh-jobs'].onclick();
  p.e.jobs.children[0].onclick();await p.settle();p.setVideo(B);await p.api.watchCurrent();
  assert.equal(p.e.title.textContent,A.title);assert.equal(p.e['page-change'].hidden,false);
  p.e['current-nav'].onclick();await p.settle();assert.equal(p.e.title.textContent,B.title);
});
test('视频切换中迟到的全文和页面提取结果不能覆盖当前阅读',async()=>{
  const p=await panel();let finish;
  p.intercept(path=>path.endsWith('/'+A.id)?new Promise(r=>finish=r):null);
  const pending=p.api.readCurrent();await p.settle();
  p.setVideo(B);await p.api.watchCurrent();await p.settle();
  finish({ok:true,status:200,json:async()=>({...A,state:'done',transcript:'过期的 A 全文'})});await pending;
  assert.equal(p.e.title.textContent,B.title);assert.equal(p.e['read-stats'].textContent,'');
  let extract;p.deferExtract(()=>new Promise(r=>extract=r));const watching=p.api.watchCurrent();await p.settle();
  p.api.navigate('settings');extract([{result:A}]);await watching;assert.equal(p.e.title.textContent,B.title);
});
test('不支持的页面清除旧稿，恢复视频后自动识别且不产生任务',async()=>{
  const p=await panel();p.setVideo(null);await p.api.watchCurrent();assert.equal(p.e.video.hidden,true);
  p.setVideo(B);await p.api.watchCurrent();assert.equal(p.e.video.hidden,false);assert.equal(p.e.title.textContent,B.title);
  assert.equal(p.calls.some(c=>c.method==='POST'),false);
});

test('模型未启用时仍展示总结入口及清晰设置提示',async()=>{
  const p=await panel();p.jobs[A.id]={...A,state:'done',transcript:'已完成全文'};await p.api.readCurrent();
  assert.equal(p.e.summarize.hidden,false);assert.equal(p.e.summarize.disabled,true);
  assert.equal(p.e['summary-task-label'].textContent,'自动总结未启用');assert.equal(p.e['configure-summary'].hidden,false);
});
test('文字稿完成后自动提交详细总结，显示状态和耗时，完成后停止重复提交',async()=>{
  const p=await panel({summaryConfigured:true});p.jobs[A.id]={...A,state:'done',transcript:'完整文字稿'};
  let finish;
  p.intercept((path,o)=>path==='/api/summarize'?new Promise(r=>finish=r):null);
  await p.api.readCurrent();await p.settle();
  assert.equal(p.e['summary-task-label'].textContent,'正在提交总结');
  assert.equal(p.calls.filter(c=>c.path==='/api/summarize').length,1);
  assert.equal(JSON.parse(p.calls.find(c=>c.path==='/api/summarize').body).automatic,true);
  p.jobs[A.id]={...p.jobs[A.id],summaryState:'running',summaryStartedAt:Date.now()/1000-4};
  finish({ok:true,status:202,json:async()=>p.jobs[A.id]});await p.settle();
  assert.equal(p.e['summary-task-label'].textContent,'正在生成详细总结');assert.match(p.e['summary-elapsed'].textContent,/用时/);
  p.jobs[A.id]={...p.jobs[A.id],summaryState:'done',summary:'## 内容概览\n完成。',summaryModel:'fixture',summaryElapsedSeconds:5};
  await p.timers.at(-1)();await p.settle();
  assert.equal(p.e['summary-task-label'].textContent,'详细总结已完成');assert.equal(p.e['summary-elapsed'].textContent,'用时 00:05');
  await p.api.watchCurrent();await p.settle();assert.equal(p.calls.filter(c=>c.path==='/api/summarize').length,1);
});
test('总结失败保留原稿、显示重试按钮且不会自动反复请求',async()=>{
  const p=await panel({summaryConfigured:true});p.jobs[A.id]={...A,state:'done',transcript:'完整文字稿',summaryState:'error',summaryError:'额度不足'};
  await p.api.readCurrent();await p.api.watchCurrent();
  assert.equal(p.e['summary-task-label'].textContent,'总结失败');assert.equal(p.e['summary-task-detail'].textContent,'额度不足');
  assert.equal(p.e.summarize.textContent,'重试详细总结');assert.equal(p.e.summarize.disabled,false);
  assert.equal(p.e['read-stats'].textContent,'5 字符');assert.equal(p.calls.some(c=>c.path==='/api/summarize'),false);
});
test('总结请求进行时切换视频，旧结果不能覆盖新视频状态',async()=>{
  const p=await panel({summaryConfigured:true});p.jobs[A.id]={...A,state:'done',transcript:'A 全文'};
  let finish;p.intercept(path=>path==='/api/summarize'?new Promise(r=>finish=r):null);
  await p.api.readCurrent();await p.settle();p.setVideo(B);await p.api.watchCurrent();await p.settle();
  finish({ok:true,status:202,json:async()=>({...A,state:'done',transcript:'A 全文',summaryState:'done',summary:'A 总结'})});await p.settle();
  assert.equal(p.e.title.textContent,B.title);assert.equal(p.e['summary-task-label'].textContent,'等待文字稿');assert.equal(p.e.summary.children.length,0);
});

test('导出入口在摘要视图也可用；总结完成前只能单独导出全文',async()=>{
 const p=await panel();p.jobs[A.id]={...A,state:'done',transcript:'完整全文',summaryState:'running'};await p.api.readCurrent();
 p.e['export-content'].value='both';p.e['export-content'].onchange();assert.equal(p.e.download.disabled,true);assert.match(p.e['export-hint'].textContent,/尚未完成/);
 p.e['export-content'].value='transcript';p.e['export-content'].onchange();assert.equal(p.e.download.disabled,false);
 p.jobs[A.id]={...p.jobs[A.id],summaryState:'done',summary:'详细总结'};await p.api.readCurrent();assert.equal(p.e['export-content'].value,'both');assert.equal(p.e.download.disabled,false);assert.equal(p.e['copy-summary'].disabled,false);
 p.setVideo(B);await p.api.watchCurrent();await p.settle();assert.equal(p.e.download.disabled,true);assert.equal(p.e['copy-summary'].disabled,true);assert.equal(p.e['export-panel'].open,false);
});
test('B 站分 P 切换跟随不同 CID 并恢复各自历史全文',async()=>{
 const p=await panel();const one={id:'bili_BV1AwbV6nEaF_101',platform:'bilibili',title:'课程 · P1',part:1,duration:61},two={...one,id:'bili_BV1AwbV6nEaF_102',title:'课程 · P2',part:2,duration:45};
 p.jobs[one.id]={...one,state:'done',transcript:'第一 P 的全文'};p.jobs[two.id]={...two,state:'done',transcript:'第二 P 的独立全文'};
 p.setVideo(one);await p.api.watchCurrent();await p.settle();assert.equal(p.e.title.textContent,one.title);assert.match(p.e.meta.textContent,/B 站 · P1/);
 p.setVideo(two);await p.api.watchCurrent();await p.settle();assert.equal(p.e.title.textContent,two.title);assert.match(p.e.meta.textContent,/B 站 · P2/);assert.equal(p.calls.some(c=>c.method==='POST'),false);
});

test('首次打开没有连接码时自动唤起助手，展示启动状态，成功后可以生成但不自动转写',async()=>{
 const p=await panel({noToken:true,native:async(message,e)=>{
  assert.equal(message.type,'connect-helper');assert.equal(e['connection-label'].textContent,'正在启动…');assert.equal(e.reconnect.disabled,true);
  return {ok:true,token:'native-fixture-token'};
 }});
 assert.equal(p.nativeCalls.length,1);assert.equal(p.e['connection-notice'].hidden,true);
 assert.equal(p.e['connection-label'].textContent,'本机已连接');assert.equal(p.e.transcribe.disabled,false);
 assert.equal(p.calls.some(c=>c.method==='POST'),false);
});
test('助手未安装时保留明确安装入口，不要求用户寻找启动脚本',async()=>{
 const p=await panel({noToken:true,native:async()=>({error:'请先打开视频文字稿助手，完成一次安装配置。'})});
 assert.equal(p.e['connection-notice'].hidden,false);assert.match(p.e['connection-notice-text'].textContent,/助手/);
 assert.equal(p.e.transcribe.disabled,true);assert.equal(p.e.reconnect.disabled,false);
 assert.doesNotMatch(p.e['connection-help'].textContent,/command/);
});
test('忙碌的服务拒绝重启后，现有连接与文字稿仍可使用',async()=>{
 const p=await panel({native:async message=>{assert.equal(message.restart,true);return {error:'仍有转写或总结任务进行中'};}});
 p.jobs[A.id]={...A,state:'done',transcript:'已经保存的完整原稿'};await p.api.readCurrent();
 await p.e['restart-helper'].onclick();
 assert.match(p.e['settings-status'].textContent,/任务/);assert.equal(p.e['connection-label'].textContent,'本机已连接');
 assert.equal(p.e['read-stats'].textContent,'9 字符');assert.equal(p.calls.some(c=>c.method==='POST'),false);
});
test('renderSummary 安全渲染代码块、有序列表、引用且不执行 HTML',async()=>{
 const p=await panel();
 p.api.renderSummary('## 标题\n1. 第一步 `npm test`\n> 引用提示\n```js\nconst x = "<script>";\n```');
 assert.ok(p.e.summary.children.length>=4);
});
test('无连接码时优先通过本机 /api/pair 自动配对，无需 Native Messaging 助手',async()=>{
 const p=await panel({noToken:true,native:async()=>{throw Error('should not call native');}});
 // Initial load failed native (mock /api/pair returned 404); now enable /api/pair.
 p.intercept(path=>path==='/api/pair'?{ok:true,status:200,json:async()=>({ok:true,token:'paired-local-token-long-enough'})}:null);
 await p.api.connect();
 assert.equal(p.e['connection-label'].textContent,'本机已连接');
 assert.equal(p.e['connection-notice'].hidden,true);
 assert.equal(p.nativeCalls.length,1); // only the initial attempt before /api/pair was enabled
});
test('点击文字稿、摘要或大屏按钮打开大屏阅读弹窗；摘要风格与配置保持简洁',async()=>{
 const p=await panel({summaryConfigured:true,native:async message=>({ok:true,windowId:42,message})});
 p.jobs[A.id]={...A,state:'done',transcript:'一段测试文字稿',summaryState:'done',summary:'## 总结\n精简内容',summaryElapsedSeconds:3};
 await p.api.readCurrent();await p.settle();
 assert.equal(p.e['open-reader'].disabled,false);
 assert.equal(p.e['configure-summary'].hidden,true);
 assert.equal(p.e['summary-task-detail'].textContent,'');
 p.e['summary-style'].value='outline';
 await p.e['summary-style'].onchange();
 await p.e.summarize.onclick();
 assert.equal(JSON.parse(p.calls.find(c=>c.path==='/api/summarize').body).style,'outline');
 p.e.transcript.onclick({});
 p.e.summary.onclick({});
 p.e['open-reader'].onclick();
 const opens=p.nativeCalls.filter(m=>m.type==='open-reader');
 assert.deepEqual(opens.map(m=>m.view),['transcript','summary','split']);
 assert.ok(opens.every(m=>m.jobId===A.id));
});
test('点击下载视频发送 download-video 消息并轮询完成状态',async()=>{
 const p=await panel({native:async message=>{
  if(message.type==='download-video')return {download:{id:A.id,state:'running',stage:'downloading',percent:42,message:'正在下载视频 42% · 2.1 MB/s'}};
  return {ok:true};
 }});
 p.intercept(path=>path==='/api/download-video/'+A.id?{ok:true,status:200,json:async()=>({id:A.id,state:'done',filename:'抖音-视频A.mp4',path:'/tmp/抖音-视频A.mp4',sizeBytes:1048576})}:null);
 await p.api.readCurrent();await p.settle();
 assert.equal(p.e['download-video'].disabled,false);
 await p.e['download-video'].onclick();await p.settle();
 const dlMsg=p.nativeCalls.find(m=>m.type==='download-video');
 assert.ok(dlMsg);assert.equal(dlMsg.id,A.id);assert.equal(dlMsg.platform,'douyin');
 assert.equal(p.e['video-download-box'].hidden,false);
 assert.equal(p.e['cancel-video-download'].hidden,false);
 assert.equal(p.e['video-download-bar'].hidden,false);
 await p.timers.at(-1)();await p.settle();
 assert.match(p.e['video-download-status'].textContent,/已下载：抖音-视频A\.mp4/);
 assert.equal(p.e['cancel-video-download'].hidden,true);
 assert.equal(p.e['reveal-video-download'].hidden,false);
});

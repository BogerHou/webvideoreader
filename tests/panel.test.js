import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as reader from '../extension/reader.js';

// Run the shipped panel module with a small DOM/Chrome boundary fake. No browser,
// model, media download, or real user storage is accessed by these scenarios.
const source=(await fs.readFile(new URL('../extension/panel.js',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'');
const html=await fs.readFile(new URL('../extension/panel.html',import.meta.url),'utf8');
function element(){return {hidden:false,disabled:false,value:'',textContent:'',children:[],dataset:{},classList:{toggle(){},add(){},remove(){}},setAttribute(){},removeAttribute(){},append(...nodes){this.children.push(...nodes)},replaceChildren(...nodes){this.children=nodes},focus(){},scrollIntoView(){}};}
const A={id:'7683138238844520570',title:'视频 A',duration:60},B={id:'7683129365064887290',title:'视频 B',duration:30};
async function panel(){
  const elements=Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],element()]));
  elements['summary-config-form'].elements=Object.values(elements);
  const document={getElementById:id=>elements[id],querySelector:()=>element(),querySelectorAll:()=>[],createElement:()=>element(),createTextNode:text=>({textContent:text}),addEventListener(){},documentElement:{style:{setProperty(){}},dataset:{}}};
  let current=A,resolveExtract=null;const calls=[],jobs={},timers=[];
  const chrome={runtime:{id:'fixture',sendMessage:async()=>{throw Error('Unexpected ASR')}},tabs:{query:async()=>[{id:1,url:'https://www.douyin.com/?recommend=1'}]},storage:{local:{get:async()=>({readerToken:'fixture-token'}),set:async()=>{}}},scripting:{executeScript:async()=>resolveExtract?await resolveExtract():[{result:current}]}};
  let intercept=null;
  const fetch=async(url,options)=>{
    const path=new URL(url).pathname;calls.push({path,method:options.method,body:options.body});
    if(intercept){const r=intercept(path,options);if(r)return r;}
    const data=path==='/api/health'?{summaryConfigured:false}:path==='/api/jobs'?{jobs:Object.values(jobs)}:path==='/api/summary-config'?{provider:'ark',enabled:false,hasKey:false}:jobs[path.split('/').at(-1)];
    return {ok:!!data,status:data?200:404,json:async()=>data||{error:'不存在'}};
  };
  const args={...reader,extractDouyinVideo:()=>{},document,chrome,location:{origin:'http://fixture'},window:{scrollY:0,scrollTo(){}},fetch,setInterval:()=>{},setTimeout:f=>{timers.push(f);return timers.length},clearTimeout:()=>{},AbortSignal,console};
  const run=new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(args),source+'\nreturn {watchCurrent,readCurrent,navigate,session};');
  const api=await run(...Object.values(args));
  return {api,e:elements,calls,jobs,setVideo:v=>current=v,deferExtract:f=>resolveExtract=f,intercept:f=>intercept=f,settle:async()=>{for(let i=0;i<15;i++)await Promise.resolve()}};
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

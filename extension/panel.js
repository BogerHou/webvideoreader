import {extractDouyinVideo} from './extract.js';
import {ReadingSession, readingParagraphs, transcriptMarkdown} from './reader.js';
const $ = id => document.getElementById(id);
const base = 'http://127.0.0.1:8765';
const session = new ReadingSession();
let token = '', transcript = '', pollTimer, health = null, jobState = '', summaryState = '', readSerial = 0, watching = false;
const extensionMode = typeof chrome !== 'undefined' && !!chrome.runtime?.id;
function status(text, error=false) { $('status').textContent=text; $('status').classList.toggle('error',error); }
function time(s=0) { return `${Math.floor(s/60).toString().padStart(2,'0')}:${Math.floor(s%60).toString().padStart(2,'0')}`; }
async function request(path, body) {
  if (!token) throw new Error('首次使用请在设置中粘贴连接码。');
  let response;
  try {
    response = await fetch(base+path, {method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(15000),
      headers:{'Content-Type':'application/json','X-Douyin-Reader-Token':token},...(body===undefined?{}:{body:JSON.stringify(body)})});
  } catch { throw new Error('本机服务未连接或响应超时。请运行“启动文字稿.command”，保留终端窗口。'); }
  const data = await response.json();
  if (!response.ok) { const e=new Error(data.error || `本机服务返回 ${response.status}`); e.code=response.status; throw e; }
  return data;
}
function fail(error) { status(error.message,true); }
function updateButtons() {
  const v=session.current;
  $('transcribe').disabled=!v || !(v.audioSources?.length || v.videoSources?.length) || ['queued','running','done'].includes(jobState);
  $('transcribe').textContent=jobState==='done'?'全文已就绪':jobState==='error'?'重试全文':'生成全文';
  for (const id of ['copy','download']) $(id).disabled=!transcript;
  $('summarize').disabled=!transcript || !health?.summaryConfigured || ['queued','running','done'].includes(summaryState);
  $('summarize').textContent=summaryState==='done'?'全文总结已保存':summaryState==='error'?'重试全文总结':'根据全文生成 AI 总结';
  $('summary-hint').textContent=health?.summaryConfigured
    ? `点击后会将完整文字稿发送至 ${health.summaryHost}（${health.summaryModel}）。结果保存在本机。`
    : health?.summaryMessage || '连接后检查总结模型配置。本机转写不需要云端模型。';
}
function showVideo(v) {
  session.select(v); clearTimeout(pollTimer); transcript=''; jobState=''; summaryState='';
  $('page-change').hidden=true;
  $('video').hidden=!v;
  $('summary-source').textContent=v?.nativeSummary?'抖音已有 AI 摘要 · 非全文转写':'暂无抖音摘要';
  $('summary').textContent=v?.nativeSummary||'此处没有可用的抖音摘要。生成全文后可使用已配置的模型总结。';
  $('chapters').replaceChildren();
  $('native-chapters').hidden=!v?.chapters?.length;
  for(const c of v?.chapters||[]) {
    const div=document.createElement('div');div.className='chapter';
    const stamp=document.createElement('span');stamp.className='chapter-time';stamp.textContent=time(c.start);
    const heading=document.createElement('strong');heading.textContent=c.title;div.append(stamp,heading);
    if(c.detail){const p=document.createElement('p');p.textContent=c.detail;div.append(p);}
    $('chapters').append(div);
  }
  $('transcript').textContent='点击“生成全文”，在本机识别声音。可以继续刷视频，任务在后台运行。';
  if(v) {
    $('title').textContent=v.title; $('meta').textContent=[v.author,time(v.duration)].filter(Boolean).join(' · ');
    $('source').href=v.url; $('video-id').textContent=`视频 ${v.id}`;
    status(v.audioSources?.length?'已识别当前视频，可生成全文。':v.videoSources?.length?'已识别当前视频，将从同一视频文件提取声音。':'没有可用的媒体源。仍可阅读已有摘要；直播、图文或受限视频暂不支持。');
  }
  updateButtons();
}
async function extractCurrent() {
  if (!extensionMode) return request('/api/sample');
  const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
  if(!tab?.id||!tab.url?.startsWith('https://www.douyin.com/')) throw new Error('请切回抖音视频标签页，再点击读取。');
  // Chrome may omit a result when a MAIN-world function throws; fail closed below.
  const results=await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',func:extractDouyinVideo});
  const [stillActive]=await chrome.tabs.query({active:true,currentWindow:true});
  if (stillActive?.id!==tab.id) throw new Error('标签页已切换，请重新读取当前视频。');
  if(!results[0]?.result) throw new Error('当前视频数据尚未加载，直播或此页面暂不支持。');
  return {...results[0].result, sourceTabId:tab.id};
}
async function readCurrent() {
  const serial=++readSerial;
  try {
    const v=await extractCurrent(); if(serial!==readSerial)return;
    showVideo(v);
    if(token) await poll(v.id,session.epoch,true);
  }catch(e){if(serial===readSerial){showVideo(null);fail(e);}}
}
function renderJob(job) {
  jobState=job.state; summaryState=job.summaryState||'';
  if(job.state==='done') {
    if(transcript!==job.transcript) {
      transcript=job.transcript;
      $('transcript').replaceChildren(...readingParagraphs(transcript).map(part=>{const p=document.createElement('p');p.textContent=part;return p;}));
    }
    status(`文字稿已就绪 · ${transcript.length} 字符 · 原始识别，未人工校对。`);
  } else if(job.state==='error') status(job.error||'转写失败，请重新读取视频后重试。',true);
  else status(job.message||'正在后台转写，可继续浏览抖音。');
  if(summaryState==='done') {
    $('summary-source').textContent=`根据完整文字稿生成 · ${job.summaryModel} · ${job.summaryHost}`;
    $('summary').textContent=job.summary;
  } else if(summaryState==='error') status(job.summaryError,true);
  else if(['queued','running'].includes(summaryState))status('正在根据完整文字稿生成总结，可切换视频或关闭侧栏。');
  updateButtons();
}
async function poll(id, epoch, optional=false) {
  clearTimeout(pollTimer);
  try {
    const job=await request('/api/jobs/'+encodeURIComponent(id));
    if(!session.accepts(epoch,id))return;
    if(job.id!==id)throw new Error('服务返回的视频编号不一致，已拒绝显示。');
    renderJob(job);
    if(['queued','running'].includes(job.state)||['queued','running'].includes(job.summaryState))pollTimer=setTimeout(()=>poll(id,epoch),2000);
    else await refreshJobs();
  }catch(e){
    if(!session.accepts(epoch,id))return;
    if(optional&&e.code===404)return;
    fail(e);
    if(!e.code)pollTimer=setTimeout(()=>poll(id,epoch),5000);
  }
}
async function refreshJobs() {
  if(!token)return;
  try {
    const result=await request('/api/jobs');
    $('job-count').textContent=`(${result.jobs.length})`; $('jobs').replaceChildren();
    for(const job of result.jobs) {
      const button=document.createElement('button');button.className='job quiet';
      button.textContent=`${{done:'已完成',running:'转写中',queued:'排队中',error:'需重试'}[job.state]||job.state} · ${job.title}`;
      button.onclick=()=>{++readSerial;showVideo(job);poll(job.id,session.epoch);};$('jobs').append(button);
    }
    if(!result.jobs.length)$('jobs').textContent='还没有任务。';
  }catch(e){$('jobs').textContent=e.message;}
}
async function connect() { health=await request('/api/health');updateButtons();await refreshJobs(); }
async function watchCurrent() {
  if(watching||!extensionMode||!session.current)return;
  watching=true;
  try {
    const v=await extractCurrent();
    const changed=v.id!==session.current?.id;
    $('page-change').hidden=!changed;
    if(changed)$('page-change-text').textContent=`页面已切换：${v.title}。下方仍是 ${session.current?.title}。后台任务继续运行。`;
    $('switch-video').hidden=false;
  }catch {
    $('page-change').hidden=false;
    $('page-change-text').textContent='当前标签页没有可识别的抖音视频。下方保留正在阅读的稿件。';
    $('switch-video').hidden=true;
  }finally{watching=false;}
}
$('read').onclick=readCurrent; $('switch-video').onclick=readCurrent;
$('transcribe').onclick=async()=>{
  const v=session.current,epoch=session.epoch;if(!v)return;
  $('transcribe').disabled=true;
  try {
    // Refresh expiring URLs and recheck ownership at the moment of submission.
    const fresh=await extractCurrent();
    if(!session.accepts(epoch,v.id))return;
    if(fresh.id!==v.id)throw new Error('页面已换到另一条视频，请先点击“读取新视频”。');
    let job;
    if(extensionMode) {
      status('正在后台确认当前视频并获取媒体地址，可以继续浏览…');
      const result=await chrome.runtime.sendMessage({type:'start-transcription',sourceTabId:fresh.sourceTabId,id:fresh.id});
      if(result?.error)throw new Error(result.error);
      if(!result?.job)throw new Error('请在 Chrome 扩展管理页重新加载“抖音文字稿”，更新后台程序。');
      job=result.job;
    } else job=await request('/api/jobs',{video:fresh});
    if(session.accepts(epoch,v.id)){renderJob(job);await poll(v.id,epoch);await refreshJobs();}
  }catch(e){if(session.accepts(epoch,v.id)){updateButtons();fail(e);}}
};
$('summarize').onclick=async()=>{
  const v=session.current,epoch=session.epoch;if(!v)return;
  $('summarize').disabled=true;
  try {const job=await request('/api/summarize',{id:v.id});if(session.accepts(epoch,v.id)){renderJob(job);await poll(v.id,epoch);}}
  catch(e){if(session.accepts(epoch,v.id)){updateButtons();fail(e);}}
};
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText(transcript);status('已复制完整文字稿。');}catch{status('复制失败，请使用“下载文字稿”。',true);}};
$('download').onclick=()=>{
  const v=session.current;if(!v||!transcript)return;
  const url=URL.createObjectURL(new Blob([transcriptMarkdown(v,transcript)],{type:'text/markdown;charset=utf-8'}));
  const a=document.createElement('a');a.href=url;a.download=`抖音文字稿-${v.id}.md`;a.click();
  setTimeout(()=>URL.revokeObjectURL(url),10000);status('已发起完整文字稿下载，请在 Chrome 下载记录中查看。');
};
$('settings-toggle').onclick=()=>{$('settings').hidden=!$('settings').hidden;};
$('save-settings').onclick=async()=>{
  token=$('token').value.trim();health=null;
  try {
    await connect();
    if(extensionMode)await chrome.storage.local.set({readerToken:token});else sessionStorage.setItem('readerToken',token);
    $('settings').hidden=true;status('已连接本机转写服务。');
    if(session.current)await poll(session.current.id,session.epoch,true);
  }catch(e){updateButtons();fail(e);}
};
$('refresh-jobs').onclick=refreshJobs;
document.querySelectorAll('[data-view]').forEach(button=>button.onclick=()=>{
  document.querySelectorAll('[data-view]').forEach(b=>b.classList.toggle('selected',b===button));
  $('summary-view').hidden=button.dataset.view!=='summary';$('transcript-view').hidden=button.dataset.view!=='transcript';
});
token=extensionMode?(await chrome.storage.local.get('readerToken')).readerToken||'':sessionStorage.getItem('readerToken')||'';
$('token').value=token;$('settings').hidden=!!token;
if(token){try{await connect();}catch(e){fail(e);}}
if(extensionMode){await readCurrent();setInterval(watchCurrent,2000);}
setInterval(refreshJobs,10000);

if(!extensionMode){$('read').textContent='读取本机测试样本';if(!session.current)status('浏览器预览模式：读取已保存的测试样本。安装扩展后才能识别当前抖音网页。');}

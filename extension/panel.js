import {platformForUrl, extractorFor, platformLabel} from './platforms.js';
import {ReadingSession, readingParagraphs, exportDocument, displayTitle, transcriptBody, jobPhase, readableError} from './reader.js';
const $ = id => document.getElementById(id);
const session = new ReadingSession();
const extensionMode = typeof chrome !== 'undefined' && !!chrome.runtime?.id;
const base = extensionMode ? 'http://127.0.0.1:8765' : location.origin;
let token='', transcript='', pollTimer, health=null, connected=false, jobState='', summaryState='', readSerial=0, watching=false;
let helperConnecting=false, connectionAttempt=null, connectionError='', lastAutoConnect=0;
let preparing=false, lastJob=null, savedJobs=[], currentPage='current', previousPage='current';
let readingSaved=false, summaryConfig=null, configDirty=false, configBusy=false;
let exportChoiceTouched=false;
let summarySubmitting=false, summarySubmitError='', renderedSummary='';
const autoSummaryAttempts=new Set();
const scrollPositions={current:0,library:0,settings:0};
function status(text, error=false) { $('status').textContent=text; $('status').classList.toggle('error',error); }
function time(s=0) { return `${Math.floor(s/60).toString().padStart(2,'0')}:${Math.floor(s%60).toString().padStart(2,'0')}`; }
function setConnection(value) {
  connected=value; $('connection').classList.toggle('connected',value);
  $('connection-label').textContent=value?'本机已连接':helperConnecting?'正在启动…':'未连接';
  $('connection-help').textContent=value?'已连接。下次打开侧栏会自动启动服务并连接，无需填写连接码。':'首次使用，请将“视频文字稿助手.app”放进应用程序并打开一次。之后侧栏会自动连接。';
  $('connection-notice').hidden=value;
  $('connection-notice-text').textContent=helperConnecting?'正在启动并连接本机服务…':connectionError||'正在连接本机助手…';
  $('reconnect').disabled=helperConnecting;$('restart-helper').disabled=helperConnecting;
  $('reconnect').textContent=helperConnecting?'正在连接…':'连接本机助手';
}
async function request(path, body, timeout=15000) {
  if(!token) throw new Error('请先在设置中连接本机服务，首次连接后会自动记住。');
  let response;
  try { response=await fetch(base+path,{method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(timeout),headers:{'Content-Type':'application/json','X-Douyin-Reader-Token':token},...(body===undefined?{}:{body:JSON.stringify(body)})}); }
  catch { connectionError='本机服务连接中断，正在等待重新连接。';setConnection(false);throw new Error(connectionError); }
  const data=await response.json();
  if(!response.ok){if(response.status===401)setConnection(false);const e=new Error(response.status===401?'连接码已失效，请在设置中重新连接。':data.error||`本机服务返回 ${response.status}`);e.code=response.status;throw e;}
  setConnection(true);return data;
}
function fail(error) { status(readableError(error.message),true);updateButtons(); }
function selectView(view) {
  document.querySelectorAll('[data-view]').forEach(b=>{const selected=b.dataset.view===view;b.classList.toggle('selected',selected);b.setAttribute('aria-selected',String(selected));b.tabIndex=selected?0:-1;});
  $('summary-view').hidden=view!=='summary';$('transcript-view').hidden=view!=='transcript';
}
function navigate(page) {
  ++readSerial;
  scrollPositions[currentPage]=window.scrollY;
  if(page==='settings'&&currentPage!=='settings')previousPage=currentPage;
  currentPage=page;
  $('workspace').hidden=page!=='current';$('library').hidden=page!=='library';$('settings').hidden=page!=='settings';
  for(const p of ['current','library']){$(p+'-nav').classList.toggle('selected',page===p);if(page===p)$(p+'-nav').setAttribute('aria-current','page');else $(p+'-nav').removeAttribute('aria-current');}
  window.scrollTo(0,scrollPositions[page]);
  if(page==='library')refreshJobs();
  if(page==='settings'&&!configDirty&&!configBusy)loadSummarySettings();
  if(page==='current'){if(!readingSaved)watchCurrent();if(readingSaved)maybeAutoSummary();}
}
function updateProgress() {
  updateSummaryProgress();
  const phase=jobPhase(lastJob,preparing);$('progress').hidden=!phase;
  if(!phase)return;
  $('progress-label').textContent=phase.label;
  document.querySelectorAll('[data-stage]').forEach((el,i)=>{el.classList.toggle('done',i<phase.step);el.classList.toggle('active',i===phase.step);});
  $('elapsed').textContent=lastJob?.createdAt?`已等待 ${time(Math.max(0,Date.now()/1000-lastJob.createdAt))}`:'';
}
function updateButtons() {
  const v=session.current,busy=preparing||['queued','running'].includes(jobState);
  const hasMedia=extensionMode||v?.audioSources?.length||v?.videoSources?.length;
  $('transcribe').disabled=!v||!!v.mediaError||!hasMedia||!connected||health?.transcriptionAvailable===false||busy||jobState==='done';
  $('transcribe').textContent=jobState==='error'?'重试转写':'生成文字稿';
  document.querySelector('.generate-row').hidden=busy||jobState==='done';
  $('task-area').hidden=!v||jobState==='done';
  $('task-hint').textContent=v?.mediaError|| (health?.transcriptionAvailable===false?'请先安装 BaoCut 转录引擎':connected?'在本机处理，可继续刷视频':'先连接本机服务');
  $('copy').disabled=!transcript;updateExport();
  $('reading-tools').hidden=!transcript;
  $('read-stats').textContent=transcript?`${Array.from(transcript).length.toLocaleString('zh-CN')} 字符`:'';
  $('model-settings').textContent=health?.summaryConfigured?`已启用 ${health.summaryModel}。文字稿完成后自动生成详细总结；重开已有稿件会补全缺失的总结。`:'自动总结未启用。填写 API Key 并打开“自动生成详细总结”开关，保存后生效。';
  updateProgress();
}
function updateExport(){
  const hasSummary=summaryState==='done'&&!!lastJob?.summary;
  $('copy-summary').disabled=!hasSummary;
  if(hasSummary&&!exportChoiceTouched)$('export-content').value='both';
  const kind=$('export-content').value;
  $('download').disabled=!lastJob||!transcript||(kind!=='transcript'&&!hasSummary);
  $('export-hint').textContent=!transcript?'文字稿完成后可导出。':kind!=='transcript'&&!hasSummary?'AI 总结尚未完成，可先选择“仅文字稿”。':'保存完整内容、原视频链接和来源信息。';
}
function updateSummaryProgress(){
  const pending=summarySubmitting||['queued','running'].includes(summaryState);
  let label='等待文字稿', detail='点击“生成文字稿”；完成后会自动开始详细总结。', state='waiting';
  if(summaryState==='done'){state='done';label='详细总结已完成';detail='已保存到本机，重新打开可直接阅读。';}
  else if(summaryState==='error'||summarySubmitError){state='error';label='总结失败';detail=lastJob?.summaryError||summarySubmitError;}
  else if(summaryState==='running'){state='running';label='正在生成详细总结';detail='模型正在整理观点、论证与关键细节。较长视频可能需要几分钟，可继续阅读或关闭侧栏。';}
  else if(summaryState==='queued'){state='queued';label='总结已排队';detail='等待前一个总结完成，轮到这篇后会自动开始。';}
  else if(summarySubmitting){state='submitting';label='正在提交总结';detail='正在把这篇完整文字稿加入总结队列。';}
  else if(!connected){state='disconnected';label='等待本机连接';detail='连接本机服务后恢复任务状态。';}
  else if(!health?.summaryConfigured){state='unconfigured';label='自动总结未启用';detail='在模型设置中填写 API Key、打开“自动生成详细总结”并保存。';}
  else if(jobState==='error'){label='等待文字稿完成';detail='先重试语音转写，文字稿完成后会自动生成详细总结。';}
  else if(transcript){label='准备生成详细总结';detail='根据整篇文字稿整理内容概览、详细要点、方法步骤和重要限制。';}
  $('summary-task').dataset.state=state;$('summary-task-label').textContent=label;
  $('summary-task-detail').textContent=detail;
  $('summary').setAttribute('aria-busy',String(pending));
  const started=summaryState==='running'?lastJob?.summaryStartedAt:summaryState==='queued'?lastJob?.summaryQueuedAt:null;
  $('summary-elapsed').textContent=started?`已${summaryState==='queued'?'等待':'用时'} ${time(Math.max(0,Date.now()/1000-started))}`:summaryState==='done'&&lastJob?.summaryElapsedSeconds!=null?`用时 ${time(lastJob.summaryElapsedSeconds)}`:'';
  $('summarize').hidden=false;
  $('summarize').disabled=!transcript||!connected||!health?.summaryConfigured||pending||summaryState==='done';
  $('summarize').textContent=summaryState==='done'?'总结已保存':pending?'正在处理…':state==='error'?'重试详细总结':'生成详细总结';
  $('configure-summary').hidden=false;
  $('summary-hint').textContent=health?.summaryConfigured?`全文交由 ${health.summaryModel} 总结 · ${health.summaryHost}`:'模型未启用时，不会发送文字稿。';
  $('summary-tab').textContent=pending?'摘要 · 生成中':summaryState==='error'||summarySubmitError?'摘要 · 需重试':summaryState==='done'?'摘要 · 已完成':'摘要';
}
function renderSummary(text){
  if(text===renderedSummary)return;renderedSummary=text;$('summary').replaceChildren();
  let list=null;
  for(const line of text.split('\n')){
    if(!line.trim()){list=null;continue;}
    const heading=line.match(/^#{1,6}\s+(.+)$/), bullet=line.match(/^\s*(?:[-*]|\d+[.)])\s+(.+)$/);
    const el=document.createElement(heading?'h3':bullet?'li':'p');
    const value=heading?heading[1]:bullet?bullet[1]:line;
    // Model output stays text. Only headings, lists and bold have presentation.
    for(const part of value.split(/(\*\*[^*]+\*\*)/g)){
      if(part.startsWith('**')&&part.endsWith('**')){const strong=document.createElement('strong');strong.textContent=part.slice(2,-2);el.append(strong);}
      else el.append(document.createTextNode(part));
    }
    if(bullet){if(!list){list=document.createElement('ul');$('summary').append(list);}list.append(el);}
    else{list=null;$('summary').append(el);}
  }
}
function maybeAutoSummary(){
  if(currentPage!=='current'||!transcript||!health?.summaryConfigured||!health?.automaticSummarySupported||!connected||summaryState||summarySubmitting||summarySubmitError)return;
  const key=`${session.current?.id}:${health.summaryRevision}`;
  if(autoSummaryAttempts.has(key))return;autoSummaryAttempts.add(key);void startSummary(true);
}
async function startSummary(automatic=false){
  const v=session.current,epoch=session.epoch;if(!v||!transcript||summarySubmitting)return;
  summarySubmitting=true;summarySubmitError='';updateSummaryProgress();
  try{
    const job=await request('/api/summarize',{id:v.id,configRevision:health?.summaryRevision,automatic});
    if(session.accepts(epoch,v.id)){summarySubmitting=false;renderJob(job);await poll(v.id,epoch);}
  }catch(e){
    if(session.accepts(epoch,v.id)){
      summarySubmitError=e.message;summarySubmitting=false;updateSummaryProgress();
      // A lost POST response may still have started the task; reconcile by GET.
      if(!e.code)pollTimer=setTimeout(()=>poll(v.id,epoch),2000);
    }
  }finally{if(session.accepts(epoch,v.id)){summarySubmitting=false;updateSummaryProgress();}}
}
function showVideo(v) {
  session.select(v);exportChoiceTouched=false;$('export-panel').open=false;$('export-content').value='transcript';clearTimeout(pollTimer);summarySubmitting=false;summarySubmitError='';renderedSummary='';transcript='';jobState='';summaryState='';lastJob=null;preparing=false;
  $('page-change').hidden=true;$('video').hidden=!v;$('empty-video').hidden=!!v;$('reading').hidden=!v;
  $('video-details').open=false;$('read-stats').textContent='';
  $('summary-source').textContent='';$('summary').replaceChildren();
  $('native-summary-details').hidden=!v?.nativeSummary;$('native-summary-text').textContent=v?.nativeSummary||'';
  $('chapters').replaceChildren();$('native-chapters').hidden=!v?.chapters?.length;
  for(const c of v?.chapters||[]){const div=document.createElement('div');div.className='chapter';const stamp=document.createElement('span');stamp.className='chapter-time';stamp.textContent=time(c.start);const heading=document.createElement('strong');heading.textContent=c.title;div.append(stamp,heading);if(c.detail){const p=document.createElement('p');p.textContent=c.detail;div.append(p);}$('chapters').append(div);}
  $('transcript').classList.add('empty-copy');$('transcript').textContent='点一下“生成文字稿”，就能在这里阅读全文。处理期间可以继续刷视频。';
  selectView('transcript');
  if(v){$('title').textContent=displayTitle(v.title);$('description').textContent=v.title;$('meta').textContent=[platformLabel(v),v.part?`P${v.part}`:'',v.author,time(v.duration)].filter(Boolean).join(' · ');$('source').href=v.url;$('video-id').textContent=`视频 ${v.id}`;status('');}
  else status('');
  scrollPositions.current=0;if(currentPage==='current')window.scrollTo(0,0);
  updateButtons();
}
async function extractCurrent() {
  if(!extensionMode)return request('/api/sample');
  const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
  const platform=platformForUrl(tab?.url);
  if(!tab?.id||!platform)throw new Error('切回抖音或 B 站普通视频页，侧栏会自动识别。');
  const results=await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',func:extractorFor(platform),args:[false]});
  const [stillActive]=await chrome.tabs.query({active:true,currentWindow:true});
  if(stillActive?.id!==tab.id)throw new Error('标签页已切换，请重新识别当前视频。');
  if(!results[0]?.result)throw new Error('当前视频还没加载好，或属于暂不支持的直播、图文。');
  return {...results[0].result,sourceTabId:tab.id};
}
async function readCurrent() {
  readingSaved=false;
  const serial=++readSerial;$('read').disabled=true;$('empty-read').disabled=true;
  try{const v=await extractCurrent();if(serial!==readSerial)return;showVideo(v);if(token)await poll(v.id,session.epoch,true);}
  catch(e){if(serial===readSerial){showVideo(null);fail(e);}}
  finally{$('read').disabled=false;$('empty-read').disabled=false;}
}
function renderJob(job) {
  lastJob=job;jobState=job.state;summaryState=job.summaryState||'';
  if(job.state==='done'){
    if(transcript!==job.transcript){transcript=job.transcript;$('transcript').classList.remove('empty-copy');$('transcript').replaceChildren(...readingParagraphs(transcriptBody(transcript)).map(part=>{
      const p=document.createElement('p');
      const cue=part.match(/^(\[\d{2,}:\d{2}(?::\d{2})?\])\s+\*\*([^*]+):\*\*\s*/);
      if(cue){const label=document.createElement('span');label.className='cue-label';label.textContent=`${cue[1]}  ${cue[2].replace(/^Speaker (\d+)$/,'说话人 $1')}`;p.append(label,document.createTextNode(part.slice(cue[0].length)));}
      else p.textContent=part;
      return p;
    }));}
    status('已保存到本机资料库');
  }else if(job.state==='error'){status(readableError(job.error)||'转写失败，可以重试。',true);$('transcript').textContent='转写还没有完成。可以重试，或先阅读已有摘要。';}
  else{status('');$('transcript').textContent='全文完成后会自动显示在这里，也会保存到资料库。';}
  if(summaryState){summarySubmitError='';}
  if(summaryState==='done'){$('summary-source').textContent=`根据完整文字稿生成 · ${job.summaryModel||'AI 总结'}`;renderSummary(job.summary||'');}
  updateButtons();
  maybeAutoSummary();
}
async function poll(id,epoch,optional=false) {
  clearTimeout(pollTimer);
  try{const job=await request('/api/jobs/'+encodeURIComponent(id));if(!session.accepts(epoch,id))return;if(job.id!==id)throw new Error('服务返回的视频编号不一致，已拒绝显示。');renderJob(job);if(['queued','running'].includes(job.state)||['queued','running'].includes(job.summaryState))pollTimer=setTimeout(()=>poll(id,epoch),2000);else await refreshJobs();}
  catch(e){if(!session.accepts(epoch,id))return;if(optional&&e.code===404)return;fail(e);if(!e.code)pollTimer=setTimeout(()=>poll(id,epoch),5000);}
}
function renderLibrary() {
  const query=$('job-search').value.trim().toLocaleLowerCase();
  const matches=savedJobs.filter(j=>`${j.title} ${j.author||''}`.toLocaleLowerCase().includes(query));
  $('jobs').replaceChildren();
  $('library-hint').textContent=query?`找到 ${matches.length} 条稿件`:`最近 ${savedJobs.length} 条任务 · 保存在本机`;
  for(const job of matches){const button=document.createElement('button');button.className='job';const title=document.createElement('span');title.className='job-title';title.textContent=displayTitle(job.title);const meta=document.createElement('span');meta.className='job-meta';const author=document.createElement('span');author.textContent=[platformLabel(job),job.part?`P${job.part}`:'',job.author,time(job.duration)].filter(Boolean).join(' · ');const state=document.createElement('span');state.className='job-state'+(job.state==='error'?' error':'');state.textContent=({done:'已保存',running:'转写中',queued:'排队中',error:'需重试'})[job.state]||job.state;meta.append(author,state);button.append(title,meta);button.onclick=()=>{++readSerial;readingSaved=true;showVideo(job);navigate('current');$('page-change').hidden=false;$('page-change-text').textContent='已暂停跟随，可以安心阅读这篇稿件。';poll(job.id,session.epoch);};$('jobs').append(button);}
  if(!matches.length){const p=document.createElement('p');p.className='empty-copy';p.textContent=query?'没有匹配的标题或作者。':'还没有保存的稿件。从当前视频开始生成第一篇。';$('jobs').append(p);}
}
async function refreshJobs() {
  if(!token){$('library-hint').textContent='连接本机服务后，可以查看已保存的稿件。';return;}
  try{const result=await request('/api/jobs');const changed=JSON.stringify(result.jobs)!==JSON.stringify(savedJobs);savedJobs=result.jobs;$('job-count').textContent=savedJobs.length?String(savedJobs.length):'';if(changed||!$('jobs').children.length)renderLibrary();updateButtons();}
  catch(e){$('library-hint').textContent=e.message;updateButtons();}
}
async function connect({manual=false,restart=false}={}){
  if(connectionAttempt)return connectionAttempt;
  const task=(async()=>{
    try{
      if(restart||!token)throw new Error('需要本机助手');
      health=await request('/api/health');
    }catch(previous){
      if(!extensionMode||manual)throw previous;
      helperConnecting=true;connectionError='';setConnection(false);
      try{
        const response=await chrome.runtime.sendMessage({type:'connect-helper',restart});
        if(response?.error)throw new Error(response.error);
        if(!response?.ok||!response.token)throw new Error('请重载“视频文字稿”扩展，再打开侧栏连接本机助手。');
        token=response.token;$('token').value=token;
        health=await request('/api/health');
      }finally{helperConnecting=false;setConnection(connected);}
    }
    connectionError='';setConnection(true);updateButtons();await refreshJobs();
  })();
  connectionAttempt=task;
  try{await task;}catch(e){connectionError=e.message;setConnection(false);throw e;}
  finally{connectionAttempt=null;}
}
async function automaticReconnect(){
  if(connected||helperConnecting||connectionAttempt||Date.now()-lastAutoConnect<60000)return;
  lastAutoConnect=Date.now();
  try{await connect();if(session.current)await poll(session.current.id,session.epoch,true);}
  catch(e){$('settings-status').textContent=e.message;updateButtons();}
}
async function watchCurrent(){
  if(watching||!extensionMode||currentPage!=='current'||readingSaved)return;
  watching=true;const serial=readSerial;
  try{
    const v=await extractCurrent();
    if(serial!==readSerial||currentPage!=='current'||readingSaved)return;
    if(v.id!==session.current?.id){
      ++readSerial;showVideo(v);if(token)void poll(v.id,session.epoch,true);
    }else {session.current={...session.current,...v};maybeAutoSummary();}
  }catch(e){
    if(serial!==readSerial||currentPage!=='current'||readingSaved)return;
    if(session.current){++readSerial;showVideo(null);}
    status(e.message);
  }finally{watching=false;}
}
$('read').onclick=readCurrent;$('empty-read').onclick=readCurrent;$('switch-video').onclick=readCurrent;
$('transcribe').onclick=async()=>{
  const v=session.current,epoch=session.epoch;if(!v)return;preparing=true;lastJob=null;updateButtons();status('');
  try{const fresh=await extractCurrent();if(!session.accepts(epoch,v.id))return;if(fresh.id!==v.id)throw new Error('页面已换到另一条视频，请先切到新视频，或回原视频后重试。');let job;
    if(extensionMode){const result=await chrome.runtime.sendMessage({type:'start-transcription',sourceTabId:fresh.sourceTabId,id:fresh.id});if(result?.error)throw new Error(result.error);if(!result?.job)throw new Error('请在 Chrome 扩展管理页重新加载“视频文字稿”，更新后台程序。');job=result.job;}
    else job=await request('/api/jobs',{video:fresh});
    if(session.accepts(epoch,v.id)){preparing=false;renderJob(job);await poll(v.id,epoch);await refreshJobs();}
  }catch(e){if(session.accepts(epoch,v.id)){preparing=false;fail(e);}}
  finally{if(session.accepts(epoch,v.id)){preparing=false;updateButtons();}}
};
$('summarize').onclick=()=>startSummary(false);
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText(transcript);status('已复制完整原稿');}catch{status('复制失败，请使用“导出”保存文字稿。',true);}};
$('copy-summary').onclick=async()=>{try{if(summaryState!=='done'||!lastJob?.summary)return;await navigator.clipboard.writeText(lastJob.summary);status('已复制完整 AI 总结');}catch{status('复制失败，请使用导出保存总结。',true);}};
$('export-content').onchange=()=>{exportChoiceTouched=true;updateExport();};
$('download').onclick=()=>{
  try{
    const result=exportDocument(session.current,lastJob,$('export-content').value,$('export-format').value);
    const url=URL.createObjectURL(new Blob([result.text],{type:result.mime}));const a=document.createElement('a');a.href=url;a.download=result.filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);
    status('已开始下载，请查看浏览器下载记录。');
  }catch(e){status(e.message,true);}
};
$('current-nav').onclick=()=>{readingSaved=false;navigate('current');};$('library-nav').onclick=()=>navigate('library');
$('settings-toggle').onclick=$('connection').onclick=()=>navigate('settings');$('close-settings').onclick=()=>navigate(previousPage);
async function reconnect(save=false,restart=false){
  $('settings-status').textContent=restart?'正在安全重启…':'正在连接…';$('settings-status').classList.remove('error');
  const previousToken=token;if(save)token=$('token').value.trim();
  try{
    await connect({manual:save,restart});
    if(currentPage==='settings'&&!configDirty)await loadSummarySettings();
    if(save){if(extensionMode)await chrome.storage.local.set({readerToken:token});else sessionStorage.setItem('readerToken',token);}
    $('settings-status').textContent='已连接。以后打开侧栏即可使用。';$('manual-connection').open=false;
    if(session.current)await poll(session.current.id,session.epoch,true);
  }catch(e){
    if(save)token=previousToken;
    $('settings-status').textContent=e.message;$('settings-status').classList.add('error');
    // A refused restart must leave an active task and its connection intact.
    if(restart&&token){try{health=await request('/api/health');}catch{}}
    updateButtons();
  }
}
$('reconnect').onclick=()=>reconnect();$('save-settings').onclick=()=>reconnect(true);
$('restart-helper').onclick=()=>reconnect(false,true);
$('connection-setup').onclick=()=>navigate('settings');
$('open-helper').onclick=async()=>{
  try{const r=await chrome.runtime.sendMessage({type:'open-helper'});if(r?.error)throw new Error(r.error);}
  catch(e){$('settings-status').textContent=e.message;}
};
$('helper-extension-id').textContent=extensionMode?chrome.runtime.id:'';
$('helper-controls').hidden=!extensionMode;
$('refresh-jobs').onclick=refreshJobs;$('job-search').oninput=renderLibrary;
document.querySelectorAll('[data-view]').forEach(button=>{button.onclick=()=>selectView(button.dataset.view);button.onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();const view=e.key==='Home'?'transcript':e.key==='End'?'summary':button.dataset.view==='transcript'?'summary':'transcript';selectView(view);$(view+'-tab').focus();}};});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&currentPage==='settings')navigate(previousPage);});
async function savePreferences(){const preferences={fontSize:$('font-size').value,theme:$('theme').value};applyPreferences(preferences);if(extensionMode)await chrome.storage.local.set({readerPreferences:preferences});else localStorage.setItem('readerPreferences',JSON.stringify(preferences));}
function applyPreferences(p={}){const font=['14','16','18'].includes(p.fontSize)?p.fontSize:'16';const theme=p.theme==='light'?'light':'dark';$('font-size').value=font;$('theme').value=theme;document.documentElement.style.setProperty('--reader-size',font+'px');document.documentElement.dataset.theme=theme;}
$('font-size').onchange=$('theme').onchange=savePreferences;
const ARK_BASE='https://ark.cn-beijing.volces.com/api/v3';
const ARK_DEFAULT_MODEL='deepseek-v4-pro-ga-260813';
function configStatus(text,error=false){$('summary-config-status').textContent=text;$('summary-config-status').classList.toggle('error',error);}
function fillSummarySettings(c){
  summaryConfig=c;configDirty=false;
  $('summary-enabled').checked=!!c.enabled;
  $('summary-provider').value=c.apiUrl?c.provider:'ark';
  $('summary-url').value=c.apiUrl||ARK_BASE;$('summary-model').value=c.model||($('summary-provider').value==='ark'?ARK_DEFAULT_MODEL:'');$('summary-key').value='';
  $('summary-key').placeholder=c.hasKey?'已保存；留空保留原密钥':'粘贴 API Key';
  $('key-hint').textContent=c.hasKey?'密钥已保存在本机。更改接口地址时需重新填写。':'只保存在这台电脑的本机服务中。';
  $('clear-summary-key').hidden=!c.hasKey;
}
async function loadSummarySettings(){
  if(!token)return;
  try{const c=await request('/api/summary-config');if(!configDirty&&!configBusy)fillSummarySettings(c);}
  catch(e){configStatus(e.code===404?'请重新启动本机服务，以使用模型配置功能。':e.message,true);}
}
function draftSummarySettings(){return {enabled:$('summary-enabled').checked,provider:$('summary-provider').value,apiUrl:$('summary-url').value.trim(),model:$('summary-model').value.trim(),apiKey:$('summary-key').value.trim()};}
function setConfigBusy(busy){configBusy=busy;for(const el of $('summary-config-form').elements)el.disabled=busy;}
$('summary-config-form').oninput=()=>{configDirty=true;configStatus('有未保存的更改');};
$('summary-provider').onchange=()=>{
  configDirty=true;
  if($('summary-provider').value==='ark'){$('summary-url').value=ARK_BASE;if(!$('summary-model').value.trim())$('summary-model').value=ARK_DEFAULT_MODEL;}
  configStatus('有未保存的更改');
};
$('summary-config-form').onsubmit=async e=>{
  e.preventDefault();if(configBusy)return;const draft=draftSummarySettings();setConfigBusy(true);configStatus('正在保存…');
  try{const c=await request('/api/summary-config',draft);fillSummarySettings(c);await connect();configStatus(c.enabled?'已启用自动总结。新文字稿完成后自动生成；已有稿件返回阅读后补全。':'已保存，AI 总结处于停用状态。');}
  catch(e){configStatus(e.message,true);}finally{setConfigBusy(false);}
};
$('test-summary').onclick=async()=>{
  if(configBusy)return;const draft=draftSummarySettings();setConfigBusy(true);configStatus('正在测试，最多等待 30 秒…');
  try{const r=await request('/api/summary-test',draft,35000);configStatus(`连接成功 · ${r.model} · ${r.elapsedSeconds} 秒。${configDirty?'配置尚未保存。':''}`);}
  catch(e){configStatus(e.message,true);}finally{setConfigBusy(false);}
};
$('clear-summary-key').onclick=async()=>{
  if(configBusy)return;setConfigBusy(true);
  try{const c=await request('/api/summary-config',{...draftSummarySettings(),enabled:false,apiKey:'',clearKey:true});fillSummarySettings(c);await connect();configStatus('已停用总结并清除本机保存的密钥。已开始的总结会继续完成。');}
  catch(e){configStatus(e.message,true);}finally{setConfigBusy(false);}
};
$('configure-summary').onclick=()=>{navigate('settings');$('summary-settings').scrollIntoView({block:'start'});};
let previewPreferences={};
if(!extensionMode){try{previewPreferences=JSON.parse(localStorage.getItem('readerPreferences')||'{}')||{};}catch{/* Recover a malformed local preference without losing access to saved work. */}}
const stored=extensionMode?await chrome.storage.local.get(['readerToken','readerPreferences']):{readerToken:sessionStorage.getItem('readerToken')||'',readerPreferences:previewPreferences};
token=stored.readerToken||'';$('token').value=token;applyPreferences(stored.readerPreferences);selectView('transcript');setConnection(false);updateButtons();
try{if(extensionMode||token)await connect();else{$('manual-connection').open=true;navigate('settings');}}
catch(e){connectionError=e.message;$('settings-status').textContent=e.message;setConnection(false);updateButtons();}
if(extensionMode){await readCurrent();setInterval(watchCurrent,1000);}
else{$('empty-read').textContent='读取本机测试样本';$('read').textContent='读取测试样本';status('预览使用已保存的测试样本。识别抖音或 B 站页面请使用扩展。');}
setInterval(refreshJobs,10000);if(extensionMode)setInterval(automaticReconnect,15000);setInterval(updateProgress,1000);

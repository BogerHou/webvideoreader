import {extractDouyinVideo} from './extract.js';
import {ReadingSession, readingParagraphs, transcriptMarkdown, displayTitle, transcriptBody, jobPhase, readableError} from './reader.js';
const $ = id => document.getElementById(id);
const base = 'http://127.0.0.1:8765';
const session = new ReadingSession();
const extensionMode = typeof chrome !== 'undefined' && !!chrome.runtime?.id;
let token='', transcript='', pollTimer, health=null, connected=false, jobState='', summaryState='', readSerial=0, watching=false;
let preparing=false, lastJob=null, savedJobs=[], currentPage='current', previousPage='current';
const scrollPositions={current:0,library:0,settings:0};
function status(text, error=false) { $('status').textContent=text; $('status').classList.toggle('error',error); }
function time(s=0) { return `${Math.floor(s/60).toString().padStart(2,'0')}:${Math.floor(s%60).toString().padStart(2,'0')}`; }
function setConnection(value) {
  connected=value; $('connection').classList.toggle('connected',value);
  $('connection-label').textContent=value?'本机已连接':'未连接';
  $('connection-help').textContent=value?'已连接这台电脑。下次打开会自动连接，无需重新填写。':'请先运行“启动文字稿.command”。首次使用需在下方粘贴连接码，以后会自动记住。';
}
async function request(path, body) {
  if(!token) throw new Error('请先在设置中连接本机服务，首次连接后会自动记住。');
  let response;
  try { response=await fetch(base+path,{method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json','X-Douyin-Reader-Token':token},...(body===undefined?{}:{body:JSON.stringify(body)})}); }
  catch { setConnection(false);throw new Error('本机服务未连接。请运行“启动文字稿.command”，再点击右上角连接状态重试。'); }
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
  scrollPositions[currentPage]=window.scrollY;
  if(page==='settings'&&currentPage!=='settings')previousPage=currentPage;
  currentPage=page;
  $('workspace').hidden=page!=='current';$('library').hidden=page!=='library';$('settings').hidden=page!=='settings';
  for(const p of ['current','library']){$(p+'-nav').classList.toggle('selected',page===p);if(page===p)$(p+'-nav').setAttribute('aria-current','page');else $(p+'-nav').removeAttribute('aria-current');}
  window.scrollTo(0,scrollPositions[page]);
  if(page==='library')refreshJobs();
}
function updateProgress() {
  const phase=jobPhase(lastJob,preparing);$('progress').hidden=!phase;
  if(!phase)return;
  $('progress-label').textContent=phase.label;
  document.querySelectorAll('[data-stage]').forEach((el,i)=>{el.classList.toggle('done',i<phase.step);el.classList.toggle('active',i===phase.step);});
  $('elapsed').textContent=lastJob?.createdAt?`已等待 ${time(Math.max(0,Date.now()/1000-lastJob.createdAt))}`:'';
}
function updateButtons() {
  const v=session.current,busy=preparing||['queued','running'].includes(jobState);
  const hasMedia=extensionMode||v?.audioSources?.length||v?.videoSources?.length;
  $('transcribe').disabled=!v||!hasMedia||!connected||busy||jobState==='done';
  $('transcribe').textContent=jobState==='error'?'重试转写':'生成文字稿';
  document.querySelector('.generate-row').hidden=busy||jobState==='done';
  $('task-area').hidden=!v||jobState==='done';
  $('task-hint').textContent=connected?'在本机处理，可继续刷视频':'先连接本机服务';
  for(const id of ['copy','download'])$(id).disabled=!transcript;
  $('reading-tools').hidden=!transcript;
  $('read-stats').textContent=transcript?`${Array.from(transcript).length.toLocaleString('zh-CN')} 字符`:'';
  $('summarize').disabled=!transcript||!connected||!health?.summaryConfigured||['queued','running','done'].includes(summaryState);
  $('summarize').textContent=summaryState==='done'?'全文总结已保存':summaryState==='error'?'重试全文总结':'生成全文总结';
  $('summarize').hidden=!health?.summaryConfigured;
  $('summary-hint').textContent=health?.summaryConfigured?`将完整文字稿发送至 ${health.summaryHost}（${health.summaryModel}）。`:'全文总结需先配置模型，可在设置中查看。';
  $('model-settings').textContent=health?.summaryConfigured?`已配置 ${health.summaryModel}（${health.summaryHost}）。只有主动点击生成全文总结才会发送文字稿。`:'未配置总结模型。语音转文字可以独立使用；接入方式见项目使用说明。';
  updateProgress();
}
function showVideo(v) {
  session.select(v);clearTimeout(pollTimer);transcript='';jobState='';summaryState='';lastJob=null;preparing=false;
  $('page-change').hidden=true;$('video').hidden=!v;$('empty-video').hidden=!!v;$('reading').hidden=!v;
  $('video-details').open=false;$('read-stats').textContent='';
  $('summary-source').textContent=v?.nativeSummary?'抖音已有摘要':'这条视频没有提供摘要';
  $('summary').textContent=v?.nativeSummary||'可以先阅读文字稿；需要提炼要点时，再使用全文总结。';
  $('chapters').replaceChildren();$('native-chapters').hidden=!v?.chapters?.length;
  for(const c of v?.chapters||[]){const div=document.createElement('div');div.className='chapter';const stamp=document.createElement('span');stamp.className='chapter-time';stamp.textContent=time(c.start);const heading=document.createElement('strong');heading.textContent=c.title;div.append(stamp,heading);if(c.detail){const p=document.createElement('p');p.textContent=c.detail;div.append(p);}$('chapters').append(div);}
  $('transcript').classList.add('empty-copy');$('transcript').textContent='点一下“生成文字稿”，就能在这里阅读全文。处理期间可以继续刷视频。';
  selectView('transcript');
  if(v){$('title').textContent=displayTitle(v.title);$('description').textContent=v.title;$('meta').textContent=[v.author,time(v.duration)].filter(Boolean).join(' · ');$('source').href=v.url;$('video-id').textContent=`视频 ${v.id}`;status('');}
  else status('');
  scrollPositions.current=0;if(currentPage==='current')window.scrollTo(0,0);
  updateButtons();
}
async function extractCurrent() {
  if(!extensionMode)return request('/api/sample');
  const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
  if(!tab?.id||!tab.url?.startsWith('https://www.douyin.com/'))throw new Error('请切回抖音视频标签页，再点击识别。');
  const results=await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',func:extractDouyinVideo});
  const [stillActive]=await chrome.tabs.query({active:true,currentWindow:true});
  if(stillActive?.id!==tab.id)throw new Error('标签页已切换，请重新识别当前视频。');
  if(!results[0]?.result)throw new Error('当前视频还没加载好，或属于暂不支持的直播、图文。');
  return {...results[0].result,sourceTabId:tab.id};
}
async function readCurrent() {
  const serial=++readSerial;$('read').disabled=true;$('empty-read').disabled=true;
  try{const v=await extractCurrent();if(serial!==readSerial)return;showVideo(v);if(token)await poll(v.id,session.epoch,true);}
  catch(e){if(serial===readSerial){if(!session.current)showVideo(null);fail(e);}}
  finally{if(serial===readSerial){$('read').disabled=false;$('empty-read').disabled=false;}}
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
  if(summaryState==='done'){$('summary-source').textContent=`根据完整文字稿生成 · ${job.summaryModel}`;$('summary').textContent=job.summary;}
  else if(summaryState==='error')status(job.summaryError,true);
  else if(['queued','running'].includes(summaryState))status('正在生成全文总结，可以继续阅读。');
  updateButtons();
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
  for(const job of matches){const button=document.createElement('button');button.className='job';const title=document.createElement('span');title.className='job-title';title.textContent=displayTitle(job.title);const meta=document.createElement('span');meta.className='job-meta';const author=document.createElement('span');author.textContent=[job.author,time(job.duration)].filter(Boolean).join(' · ');const state=document.createElement('span');state.className='job-state'+(job.state==='error'?' error':'');state.textContent=({done:'已保存',running:'转写中',queued:'排队中',error:'需重试'})[job.state]||job.state;meta.append(author,state);button.append(title,meta);button.onclick=()=>{++readSerial;showVideo(job);navigate('current');poll(job.id,session.epoch);};$('jobs').append(button);}
  if(!matches.length){const p=document.createElement('p');p.className='empty-copy';p.textContent=query?'没有匹配的标题或作者。':'还没有保存的稿件。从当前视频开始生成第一篇。';$('jobs').append(p);}
}
async function refreshJobs() {
  if(!token){$('library-hint').textContent='连接本机服务后，可以查看已保存的稿件。';return;}
  try{const result=await request('/api/jobs');const changed=JSON.stringify(result.jobs)!==JSON.stringify(savedJobs);savedJobs=result.jobs;$('job-count').textContent=savedJobs.length?String(savedJobs.length):'';if(changed||!$('jobs').children.length)renderLibrary();updateButtons();}
  catch(e){$('library-hint').textContent=e.message;updateButtons();}
}
async function connect(){health=await request('/api/health');updateButtons();await refreshJobs();}
async function watchCurrent(){
  if(watching||!extensionMode||!session.current)return;watching=true;
  try{const v=await extractCurrent();const changed=v.id!==session.current?.id;$('page-change').hidden=!changed;if(changed)$('page-change-text').textContent=`新视频：${displayTitle(v.title)}`;$('switch-video').hidden=false;}
  catch{$('page-change').hidden=false;$('page-change-text').textContent='当前页面没有可识别的视频，已为你保留这篇稿件。';$('switch-video').hidden=true;}
  finally{watching=false;}
}
$('read').onclick=readCurrent;$('empty-read').onclick=readCurrent;$('switch-video').onclick=readCurrent;
$('transcribe').onclick=async()=>{
  const v=session.current,epoch=session.epoch;if(!v)return;preparing=true;lastJob=null;updateButtons();status('');
  try{const fresh=await extractCurrent();if(!session.accepts(epoch,v.id))return;if(fresh.id!==v.id)throw new Error('页面已换到另一条视频，请先切到新视频，或回原视频后重试。');let job;
    if(extensionMode){const result=await chrome.runtime.sendMessage({type:'start-transcription',sourceTabId:fresh.sourceTabId,id:fresh.id});if(result?.error)throw new Error(result.error);if(!result?.job)throw new Error('请在 Chrome 扩展管理页重新加载“抖音文字稿”，更新后台程序。');job=result.job;}
    else job=await request('/api/jobs',{video:fresh});
    if(session.accepts(epoch,v.id)){preparing=false;renderJob(job);await poll(v.id,epoch);await refreshJobs();}
  }catch(e){if(session.accepts(epoch,v.id)){preparing=false;fail(e);}}
  finally{if(session.accepts(epoch,v.id)){preparing=false;updateButtons();}}
};
$('summarize').onclick=async()=>{const v=session.current,epoch=session.epoch;if(!v)return;$('summarize').disabled=true;try{const job=await request('/api/summarize',{id:v.id});if(session.accepts(epoch,v.id)){renderJob(job);await poll(v.id,epoch);}}catch(e){if(session.accepts(epoch,v.id)){updateButtons();fail(e);}}};
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText(transcript);status('已复制完整原稿');}catch{status('复制失败，请使用“导出”保存文字稿。',true);}};
$('download').onclick=()=>{const v=session.current;if(!v||!transcript)return;const url=URL.createObjectURL(new Blob([transcriptMarkdown(v,transcript)],{type:'text/markdown;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=`抖音文字稿-${v.id}.md`;a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);status('已导出 Markdown，请查看浏览器下载记录。');};
$('current-nav').onclick=()=>navigate('current');$('library-nav').onclick=()=>navigate('library');
$('settings-toggle').onclick=$('connection').onclick=()=>navigate('settings');$('close-settings').onclick=()=>navigate(previousPage);
async function reconnect(save=false){$('settings-status').textContent='正在连接…';$('settings-status').classList.remove('error');const previousToken=token;if(save)token=$('token').value.trim();try{await connect();if(save){if(extensionMode)await chrome.storage.local.set({readerToken:token});else sessionStorage.setItem('readerToken',token);}$('settings-status').textContent='已连接，下次会自动记住。';$('manual-connection').open=false;if(session.current)await poll(session.current.id,session.epoch,true);}catch(e){if(save)token=previousToken;$('settings-status').textContent=e.message;$('settings-status').classList.add('error');$('manual-connection').open=!token;updateButtons();}}
$('reconnect').onclick=()=>reconnect();$('save-settings').onclick=()=>reconnect(true);
$('refresh-jobs').onclick=refreshJobs;$('job-search').oninput=renderLibrary;
document.querySelectorAll('[data-view]').forEach(button=>{button.onclick=()=>selectView(button.dataset.view);button.onkeydown=e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();const view=e.key==='Home'?'transcript':e.key==='End'?'summary':button.dataset.view==='transcript'?'summary':'transcript';selectView(view);$(view+'-tab').focus();}};});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&currentPage==='settings')navigate(previousPage);});
async function savePreferences(){const preferences={fontSize:$('font-size').value,theme:$('theme').value};applyPreferences(preferences);if(extensionMode)await chrome.storage.local.set({readerPreferences:preferences});else localStorage.setItem('readerPreferences',JSON.stringify(preferences));}
function applyPreferences(p={}){const font=['14','16','18'].includes(p.fontSize)?p.fontSize:'16';const theme=p.theme==='light'?'light':'dark';$('font-size').value=font;$('theme').value=theme;document.documentElement.style.setProperty('--reader-size',font+'px');document.documentElement.dataset.theme=theme;}
$('font-size').onchange=$('theme').onchange=savePreferences;
let previewPreferences={};
if(!extensionMode){try{previewPreferences=JSON.parse(localStorage.getItem('readerPreferences')||'{}')||{};}catch{/* Recover a malformed local preference without losing access to saved work. */}}
const stored=extensionMode?await chrome.storage.local.get(['readerToken','readerPreferences']):{readerToken:sessionStorage.getItem('readerToken')||'',readerPreferences:previewPreferences};
token=stored.readerToken||'';$('token').value=token;applyPreferences(stored.readerPreferences);selectView('transcript');setConnection(false);updateButtons();
if(token){try{await connect();}catch(e){fail(e);}}
else{$('manual-connection').open=true;navigate('settings');}
if(extensionMode){await readCurrent();setInterval(watchCurrent,2000);}
else{$('empty-read').textContent='读取本机测试样本';$('read').textContent='读取测试样本';status('预览使用已保存的测试样本。识别抖音页面请使用扩展。');}
setInterval(refreshJobs,10000);setInterval(updateProgress,1000);

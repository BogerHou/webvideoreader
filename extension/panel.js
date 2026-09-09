import {extractDouyinVideo} from './extract.js';
const $ = id => document.getElementById(id);
const base = 'http://127.0.0.1:8765';
let token = '', current = null, transcript = '', generation = 0, pollTimer;
const extensionMode = typeof chrome !== 'undefined' && !!chrome.runtime?.id;
function status(text, error=false) { $('status').textContent=text; $('status').classList.toggle('error',error); }
function time(s) { return `${Math.floor(s/60).toString().padStart(2,'0')}:${Math.floor(s%60).toString().padStart(2,'0')}`; }
async function request(path, body) {
  const response = await fetch(base+path, {method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json','X-Douyin-Reader-Token':token},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `本机服务返回 ${response.status}`);
  return data;
}
function fail(error) { status(error.message === 'Failed to fetch' ? '本机转写服务未连接，请先运行 python3 server.py。' : error.message,true); }
function showVideo(v) {
  generation++; clearTimeout(pollTimer); current=v; transcript='';
  $('video').hidden=false; $('title').textContent=v.title; $('meta').textContent=[v.author,time(v.duration)].filter(Boolean).join(' · '); $('source').href=v.url;
  $('summary-source').textContent=v.nativeSummary?'抖音已有 AI 摘要':'暂无抖音摘要';
  $('summary').textContent=v.nativeSummary||'这条视频没有提供摘要。生成全文后，可以连接模型重新总结。';
  $('chapters').replaceChildren();
  for(const c of v.chapters||[]) {
    const div=document.createElement('div');div.className='chapter';
    const stamp=document.createElement('span');stamp.className='chapter-time';stamp.textContent=time(c.start);
    const title=document.createElement('strong');title.textContent=c.title;div.append(stamp,title);
    if(c.detail){const p=document.createElement('p');p.textContent=c.detail;div.append(p);}
    $('chapters').append(div);
  }
  $('transcript').textContent='点击“生成全文”，在本机识别完整音轨。可以继续刷视频，任务在后台运行。';
  $('transcribe').disabled=!v.audioSources?.length;
  for(const id of ['copy','download','summarize'])$(id).disabled=true;
  status(v.audioSources?.length?'已识别当前视频，可读取摘要或生成全文。':'已读取视频，但尚未发现独立音轨。此验证版暂不支持该视频转写。',!v.audioSources?.length);
}
async function readCurrent() {
  try {
    if(!extensionMode) { showVideo(await request('/api/sample')); return; }
    const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
    if(!tab?.id||!tab.url?.startsWith('https://www.douyin.com/')) throw new Error('请切回抖音视频标签页，再点击读取。');
    const results=await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',func:extractDouyinVideo});
    if(!results[0]?.result) throw new Error('未能读取视频，请刷新抖音后重试。');
    showVideo(results[0].result);
  } catch(e){fail(e);}
}
function showTranscript(job) {
  transcript=job.transcript; $('transcript').textContent=transcript;
  for(const id of ['copy','download'])$(id).disabled=!transcript;
  $('summarize').disabled=!transcript; $('transcribe').disabled=false;
  status(`文字稿已就绪 · ${transcript.length} 字符 · 原始识别结果，尚未人工校对。`);
}
async function poll(id, epoch) {
  try {
    const job=await request('/api/jobs/'+encodeURIComponent(id));
    if(epoch!==generation)return;
    if(job.state==='done'){showTranscript(job);return;}
    if(job.state==='error')throw new Error(job.error);
    status(job.message||'正在后台转写，可继续浏览抖音。');
    pollTimer=setTimeout(()=>poll(id,epoch),2000);
  }catch(e){if(epoch===generation){$('transcribe').disabled=false;fail(e);}}
}
$('read').onclick=readCurrent;
$('transcribe').onclick=async()=>{if(!current)return;const epoch=generation;$('transcribe').disabled=true;try{const job=await request('/api/jobs',{video:current});if(epoch===generation)await poll(job.id,epoch);}catch(e){if(epoch===generation){$('transcribe').disabled=false;fail(e);}}};
$('summarize').onclick=async()=>{const epoch=generation;$('summarize').disabled=true;try{status('正在根据全文生成 AI 总结…');const result=await request('/api/summarize',{id:current.id});if(epoch!==generation)return;$('summary-source').textContent='根据完整文字稿生成的 AI 总结';$('summary').textContent=result.summary;status('AI 总结已完成。');document.querySelector('[data-view="summary"]').click();}catch(e){if(epoch===generation)fail(e);}finally{if(epoch===generation)$('summarize').disabled=false;}};
$('copy').onclick=async()=>{try{await navigator.clipboard.writeText(transcript);status('已复制文字稿。');}catch(e){fail(e);}};
$('download').onclick=()=>{const url=URL.createObjectURL(new Blob([`# ${current.title}\n\n来源：${current.url}\n\n原始语音转写，未人工校对。\n\n${transcript}`],{type:'text/markdown;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=`抖音文字稿-${current.id}.md`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
$('settings-toggle').onclick=()=>{$('settings').hidden=!$('settings').hidden;};
$('save-settings').onclick=async()=>{token=$('token').value.trim();if(extensionMode)await chrome.storage.local.set({readerToken:token});else sessionStorage.setItem('readerToken',token);$('settings').hidden=true;try{await request('/api/health');status('已连接本机转写服务。');}catch(e){fail(e);}};
document.querySelectorAll('[data-view]').forEach(button=>button.onclick=()=>{document.querySelectorAll('[data-view]').forEach(b=>b.classList.toggle('selected',b===button));$('summary-view').hidden=button.dataset.view!=='summary';$('transcript-view').hidden=button.dataset.view!=='transcript';});
token=extensionMode?(await chrome.storage.local.get('readerToken')).readerToken||'':sessionStorage.getItem('readerToken')||'';
$('token').value=token;
if(extensionMode) await readCurrent();

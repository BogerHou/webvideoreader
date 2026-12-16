import test from 'node:test';
import assert from 'node:assert/strict';
import * as background from '../extension/background.js';

const id='7666804016101199139';
const video=(idValue=id,url='https://v26-web.douyinvod.com/fresh-audio')=>({id:idValue,title:'当前视频',duration:1605,audioSources:[{url}],videoSources:[]});
function browserFixture({wrongId=false,neverReady=false,detail=false}={}) {
  let ticks=0,reads=0;
  const calls={created:[],removed:[],posted:[],updated:[]};
  const api={
    tabs:{get:async tabId=>({id:tabId,url:detail?`https://www.douyin.com/video/${id}`:'https://www.douyin.com/?recommend=1'}),
      create:async options=>{calls.created.push(options);return {id:22};},
      update:async (tabId,options)=>calls.updated.push({tabId,options}),
      remove:async tabId=>calls.removed.push(tabId)},
    storage:{local:{get:async()=>({readerToken:'test-token'})}},
    scripting:{executeScript:async ({target})=>{
      if(target.tabId===11)return [{result:video(id,'https://v26-web-prime.douyinvod.com/refused-audio')}];
      if(neverReady||++reads<2)return [];
      return [{result:video(wrongId?'7682986438648411364':id)}];
    }}
  };
  const fetcher=async(url,options)=>{
    calls.posted.push({url,options});
    // Reproduce the observed CDN difference: feed source fails, detail source works.
    const sent=JSON.parse(options.body).video;
    if(sent.audioSources[0].url.includes('-prime.'))return {ok:false,json:async()=>({error:'HTTP 403'})};
    return {ok:true,json:async()=>({id:sent.id,state:'queued'})};
  };
  const timing={now:()=>ticks,sleep:async ms=>{ticks+=ms;},timeoutMs:1000};
  return {api,calls,fetcher,timing};
}

test('推荐流拒绝下载时，后台获取同一视频详情源再提交，不打断原标签页',async()=>{
  const {api,calls,fetcher,timing}=browserFixture();
  const job=await background.startTranscription(api,{sourceTabId:11,id},fetcher,timing);
  assert.equal(job.id,id);assert.deepEqual(calls.created,[{url:`https://www.douyin.com/video/${id}`,active:false}]);
  assert.deepEqual(calls.removed,[22]);assert.deepEqual(calls.updated,[{tabId:22,options:{muted:true}}]);assert.equal(calls.posted.length,1);
  const sent=JSON.parse(calls.posted[0].options.body).video;
  assert.equal(sent.id,id);assert.ok(!sent.audioSources[0].url.includes('-prime.'));
  assert.equal(calls.posted[0].url,'http://127.0.0.1:8765/api/jobs');
});
test('后台执行完整提交，侧栏不必继续等待或保持打开',async()=>{
  const {api,calls,fetcher,timing}=browserFixture();
  const work=background.startTranscription(api,{sourceTabId:11,id},fetcher,timing);
  await work;assert.equal(calls.posted.length,1);assert.equal(calls.posted[0].options.headers['X-Douyin-Reader-Token'],'test-token');
});
test('详情页返回其他视频时拒绝提交，并关闭自己创建的临时页',async()=>{
  const {api,calls,fetcher,timing}=browserFixture({wrongId:true});
  await assert.rejects(background.startTranscription(api,{sourceTabId:11,id},fetcher,timing),/视频编号/);
  assert.equal(calls.posted.length,0);assert.deepEqual(calls.removed,[22]);
});
test('详情数据一直未就绪时给出错误并清理临时页，不提交预载内容',async()=>{
  const {api,calls,fetcher,timing}=browserFixture({neverReady:true});
  await assert.rejects(background.startTranscription(api,{sourceTabId:11,id},fetcher,timing),/加载/);
  assert.equal(calls.posted.length,0);assert.deepEqual(calls.removed,[22]);
});
test('发起前原标签页已切换视频时，拒绝错误归属',async()=>{
  const {api,calls,fetcher,timing}=browserFixture();
  await assert.rejects(background.startTranscription(api,{sourceTabId:11,id:'7682986438648411364'},fetcher,timing),/切换/);
  assert.equal(calls.created.length,0);assert.equal(calls.posted.length,0);
});
test('并发重复点击只创建一个临时页、提交一次任务',async()=>{
  const {api,calls,fetcher,timing}=browserFixture();
  const [a,b]=await Promise.all([background.startTranscription(api,{sourceTabId:11,id},fetcher,timing),background.startTranscription(api,{sourceTabId:11,id},fetcher,timing)]);
  assert.equal(a.id,b.id);assert.equal(calls.created.length,1);assert.equal(calls.posted.length,1);
});
test('缺少连接码或非抖音标签页时不创建临时页',async()=>{
  const f=browserFixture();f.api.storage.local.get=async()=>({});
  await assert.rejects(background.startTranscription(f.api,{sourceTabId:11,id},f.fetcher,f.timing),/连接码/);
  assert.equal(f.calls.created.length,0);
  const other=browserFixture();other.api.tabs.get=async()=>({url:'https://example.com/'});
  await assert.rejects(background.startTranscription(other.api,{sourceTabId:11,id},other.fetcher,other.timing),/抖音/);
  assert.equal(other.calls.created.length,0);
});

function biliFixture({wrongPart=false,switched=false}={}){
 const f=browserFixture({detail:true});const bvid='BV1AwbV6nEaF',cid='102';
 const current={id:`bili_${bvid}_${cid}`,platform:'bilibili',bvid,cid,part:2,title:'课程 · P2',duration:45,url:`https://www.bilibili.com/video/${bvid}/?p=2`,audioSources:[],videoSources:[]};
 f.api.tabs.get=async()=>({id:11,url:current.url});
 f.calls.scripts=[];
 f.api.scripting.executeScript=async o=>{f.calls.scripts.push({name:o.func.name,args:o.args,tabId:o.target.tabId});return [{result:o.target.tabId===11?{...current,...(switched?{id:`bili_${bvid}_103`}:{})}:{...current,id:wrongPart?`bili_${bvid}_101`:current.id,audioSources:[{url:'https://upos.bilivideo.com/part2'}]}}]};
 return {...f,current};
}
test('B 站在后台新建同一分 P 详情文档取得新音轨，不使用当前页的旧播放数据',async()=>{
 const f=biliFixture();await background.startTranscription(f.api,{sourceTabId:11,id:f.current.id},f.fetcher,f.timing);
 assert.deepEqual(f.calls.created,[{url:f.current.url,active:false}]);assert.deepEqual(f.calls.removed,[22]);assert.equal(f.calls.posted.length,1);
 assert.deepEqual(f.calls.scripts.map(s=>s.args),[[false],[true]]);assert.ok(f.calls.scripts.every(s=>s.name==='extractBilibiliVideo'));
 const sent=JSON.parse(f.calls.posted[0].options.body).video;assert.equal(sent.part,2);assert.equal(sent.cid,'102');
});
test('B 站详情回到了 P1 或用户已切到其他 P 时拒绝错误归属',async()=>{
 for(const options of [{wrongPart:true},{switched:true}]){const f=biliFixture(options);await assert.rejects(background.startTranscription(f.api,{sourceTabId:11,id:f.current.id},f.fetcher,f.timing),/编号|切换/);assert.equal(f.calls.posted.length,0);}
});
test('拒绝 MAIN 世界伪造跨平台详情页跳转，支持 YouTube 字幕直接提交而不开临时页',async()=>{
 const fake=browserFixture();
 fake.api.scripting.executeScript=async()=>[{result:{id,platform:'bilibili',bvid:'BV1AwbV6nEaF',part:1,audioSources:[]}}];
 await assert.rejects(background.startTranscription(fake.api,{sourceTabId:11,id},fake.fetcher,fake.timing),/平台/);
 assert.equal(fake.calls.created.length,0);

 const yt=browserFixture();const yid='yt_dQw4w9WgXcQ';
 yt.api.tabs.get=async()=>({id:11,url:'https://www.youtube.com/watch?v=dQw4w9WgXcQ'});
 yt.api.scripting.executeScript=async()=>[{result:{id:yid,platform:'youtube',title:'YT',duration:60,subtitles:[{start:0,end:2,text:'足够长的字幕内容用于直接提交'}]}}];
 const ytFetcher=async(url,options)=>{yt.calls.posted.push({url,options});return {ok:true,json:async()=>({id:yid,state:'done'})};};
 const job=await background.startTranscription(yt.api,{sourceTabId:11,id:yid,preferSubtitles:true},ytFetcher,yt.timing);
 assert.equal(job.id,yid);assert.equal(yt.calls.created.length,0);
 assert.equal(JSON.parse(yt.calls.posted[0].options.body).video.subtitles.length,1);
});

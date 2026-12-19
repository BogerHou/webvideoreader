import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {extractBilibiliVideo} from '../extension/bilibili.js';
import {platformForUrl,validVideoId} from '../extension/platforms.js';
const bvid='BV1AwbV6nEaF';
function fixture(){return {bvid,p:1,cid:101,videoData:{bvid,title:'课程',owner:{name:'老师'},pages:[{page:1,cid:101,duration:61,part:'概念'},{page:2,cid:102,duration:45,part:'实践'}]}};}
function play(){return {code:0,data:{timelength:61000,dash:{audio:[{codecs:'mp4a.40.2',bandwidth:32000,baseUrl:'https://peer.bilivideo.cn/a',backupUrl:['https://upos.bilivideo.com/a','https://evil-bilivideo.com/a','https://upos.bilivideo.com:8080/a']}]}}};}
function run({state=fixture(),playinfo=play(),p=1,url=`https://www.bilibili.com/video/${bvid}/?p=${p}`,navigation=url,media=false}={}){
 return vm.runInNewContext(`(${extractBilibiliVideo.toString()})(${media})`,{location:{href:url},URL,window:{__INITIAL_STATE__:state,__playinfo__:playinfo},performance:{getEntriesByType:()=>[{name:navigation}]}});
}
test('B 站按当前 BV + CID 标识一 P，自动识别不读取音轨',()=>{const a=run();assert.equal(a.id,`bili_${bvid}_101`);assert.equal(a.title,'课程 · P1 概念');assert.equal(a.duration,61);assert.equal(a.audioSources.length,0);assert.equal(a.nativeSummary,'');});
test('同一 BV 的下一 P 使用不同稿件身份和这一 P 的时长标题',()=>{const s=fixture();s.p=2;s.cid=102;const b=run({state:s,p:2});assert.equal(b.id,`bili_${bvid}_102`);assert.equal(b.url,`https://www.bilibili.com/video/${bvid}/?p=2`);assert.equal(b.duration,45);assert.equal(b.title,'课程 · P2 实践');});
test('切换中的旧 BV、旧 CID、旧 P 不能归属于新页面',()=>{for(const modify of [s=>s.bvid='BV1PMge6wE3E',s=>s.cid=102,s=>s.p=2]){const s=fixture();modify(s);assert.throws(()=>run({state:s}),/切换|加载/);}assert.throws(()=>run({p:2}),/加载/);});
test('媒体只从全新同一 P 文档获取，并优先常规官方 CDN 备份',()=>{const a=run({media:true});assert.equal(a.audioSources[0].url,'https://upos.bilivideo.com/a');assert.equal(a.audioSources.length,2);assert.throws(()=>run({media:true,navigation:`https://www.bilibili.com/video/${bvid}/?p=2`}),/切换前/);});
test('试看、加密、付费和互动视频不会提交为完整文字稿',()=>{for(const key of ['is_preview','drm_tech_type']){const p=play();p.data[key]=1;assert.match(run({playinfo:p,media:true}).mediaError,/不是完整/);}const p=play();p.data.timelength=30000;assert.match(run({playinfo:p,media:true}).mediaError,/不是完整/);for(const key of ['pay','is_stein_gate']){const s=fixture();s.videoData.rights={[key]:1};const a=run({state:s,media:true});assert.ok(a.mediaError);assert.equal(a.audioSources.length,0);}});
test('没有 DASH 时只允许完整单文件回退，不能只转写分段视频的第一段',()=>{const p=play();delete p.data.dash;p.data.durl=[{url:'https://upos.bilivideo.com/full.mp4'}];assert.equal(run({playinfo:p,media:true}).videoSources.length,1);p.data.durl.push({url:'https://upos.bilivideo.com/second.mp4'});assert.match(run({playinfo:p,media:true}).mediaError,/分段/);});
test('平台识别拒绝伪造主机、番剧直播和无效编号，保留旧抖音编号',()=>{assert.equal(platformForUrl(`https://www.bilibili.com/video/${bvid}?p=2`),'bilibili');assert.equal(platformForUrl('https://www.bilibili.com/list/watchlater?bvid='+bvid),'bilibili');for(const url of ['https://www.bilibili.com.evil.test/video/'+bvid,'https://www.bilibili.com/bangumi/play/ep123','https://live.bilibili.com/123'])assert.equal(platformForUrl(url),null);assert.ok(validVideoId('7683138238844520570'));assert.ok(validVideoId(`bili_${bvid}_102`));for(const id of ['../../x',`bili_${bvid}_0`,`${bvid}_102`])assert.equal(validVideoId(id),false);});
test('B 站支持 state.p 缺省、海外 akamaized CDN、NaN 时长拦截及 safe=true 结构化错误',()=>{
  const s=fixture();delete s.p;const out=run({state:s});assert.equal(out.id,`bili_${bvid}_101`);
  const sBad=fixture();sBad.videoData.pages[0].duration=NaN;assert.match(run({state:sBad,media:true}).mediaError,/不是完整/);
  const p=play();p.data.dash.audio=[{codecs:'mp4a.40.2',bandwidth:32000,baseUrl:'https://upos-hz-mirrorakam.akamaized.net/audio.m4s'}];
  assert.equal(run({playinfo:p,media:true}).audioSources[0].url,'https://upos-hz-mirrorakam.akamaized.net/audio.m4s');
  const err=vm.runInNewContext(`(${extractBilibiliVideo.toString()})(false, true)`,{location:{href:'https://www.bilibili.com/bangumi/play/ep1'},URL,window:{},performance:{getEntriesByType:()=>[]}});
  assert.match(err.__extractError,/普通视频页/);
  const hdPlay=play();
  hdPlay.data.dash.audio.push({codecs:'mp4a.40.2',bandwidth:192000,baseUrl:'https://upos.bilivideo.com/audio-hi.m4s'});
  hdPlay.data.dash.video=[
    {codecs:'hev1.1.6.L120.90',height:1080,bandwidth:3000000,baseUrl:'https://upos.bilivideo.com/hevc-1080.m4s'},
    {codecs:'avc1.640032',height:720,bandwidth:1500000,baseUrl:'https://upos.bilivideo.com/avc-720.m4s'},
    {codecs:'avc1.640032',height:1080,bandwidth:2500000,baseUrl:'https://upos.bilivideo.com/avc-1080.m4s'},
  ];
  const hdOut=run({playinfo:hdPlay,media:true});
  assert.equal(hdOut.audioSources[0].url,'https://upos.bilivideo.com/a');
  assert.equal(hdOut.bestAudioSources[0].url,'https://upos.bilivideo.com/audio-hi.m4s');
  assert.equal(hdOut.dashVideoSources[0].url,'https://upos.bilivideo.com/avc-1080.m4s');
});

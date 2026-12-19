import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {extractDouyinVideo} from '../extension/extract.js';
const id='7683138238844520570';
function makeItem(vid=id) { return {awemeId:vid,desc:'知识视频',authorInfo:{nickname:'作者'},authenticationToken:'must-not-escape',video:{duration:564314,bitRateAudioList:[{mediaType:'audio',size:100,bitrate:48,urlList:[{src:'https://v26-web.douyinvod.com/audio.m4a'},{src:'https://www.douyin.com/aweme/v1/play/?uifid=secret'}]}]},chapterInfo:{chapterAbstract:'已有摘要',list:[{timestamp:69000,desc:'步骤',detail:'原生章节'}]}}; }
function element(item, active=false) { return {parentElement:null,getAttribute:()=>item.awemeId,__reactFiber$fixture:{memoizedProps:{},return:{memoizedProps:active?{item}:{awemeInfo:item}}}}; }
function run({active=null,roots=[],pathname='/',host='www.douyin.com'}={}) { return vm.runInNewContext(`(${extractDouyinVideo.toString()})()`, {location:{hostname:host,pathname},document:{querySelector:()=>active,querySelectorAll:()=>roots},URL,URLSearchParams}); }
test('推荐流只读取选中的视频，过滤账户标识与站内带身份参数的地址',()=>{const out=run({active:element(makeItem(),true)});assert.equal(out.id,id);assert.equal(out.chapters[0].start,69);assert.equal(out.audioSources.length,1);assert.ok(!JSON.stringify(out).includes('secret'));assert.ok(!JSON.stringify(out).includes('authenticationToken'));assert.equal(out.nativeSummary,'已有摘要');});
test('详情页不会把预加载的其他视频当成当前视频',()=>{const out=run({pathname:`/video/${id}`,roots:[element(makeItem('7682056195934358827')),element(makeItem())]});assert.equal(out.id,id);});
test('直播或无法定位的视频明确失败，不提取评论冒充全文',()=>{assert.throws(()=>run(),/没有可识别/);assert.throws(()=>run({pathname:`/video/${id}`,roots:[]}),/尚未加载/);});
test('没有独立音轨时仍可返回摘要，不伪造转写能力',()=>{const item=makeItem();item.video.bitRateAudioList=[];const out=run({active:element(item,true)});assert.equal(out.audioSources.length,0);assert.equal(out.nativeSummary,'已有摘要');});
test('拒绝非抖音网页',()=>assert.throws(()=>run({host:'example.com'}),/请先打开/));
test('详情路由优先于背景推荐流，不能读取被详情遮挡的视频',()=>{const out=run({active:element(makeItem('7682056195934358827'),true),pathname:`/video/${id}`,roots:[element(makeItem())]});assert.equal(out.id,id);});
test('无独立音轨时仅返回同一视频的官方播放源',()=>{const item=makeItem();item.video.bitRateAudioList=[];item.video.playAddr=[{src:'https://v26-web.douyinvod.com/current.mp4'},{src:'https://www.douyin.com/play?uifid=secret'},{src:'https://v26-web.douyinvod.com:8443/no'}];const out=run({active:element(item,true)});assert.equal(out.videoSources.length,1);assert.equal(out.videoSources[0].url,'https://v26-web.douyinvod.com/current.mp4');});
test('预加载对象不匹配时失败，不任意选择一个媒体源',()=>{const active=element(makeItem('7682056195934358827'),true);active.getAttribute=()=>id;assert.throws(()=>run({active}),/尚未加载/);});
test('拒绝图文笔记、降权 prime CDN 并支持 safe=true 结构化错误',()=>{
  const note=makeItem();note.awemeType=68;assert.throws(()=>run({active:element(note,true)}),/图文/);
  const safeErr=vm.runInNewContext(`(${extractDouyinVideo.toString()})(false, true)`,{location:{hostname:'www.douyin.com',pathname:'/'},document:{querySelector:()=>null,querySelectorAll:()=>[]},URL,URLSearchParams});
  assert.match(safeErr.__extractError,/图文暂不支持/);
  const item=makeItem();item.video.bitRateAudioList=[{mediaType:'audio',bitrate:48,urlList:['https://v26-web-prime.douyinvod.com/a','https://v26-web.douyinvod.com/b']}];
  const out=run({active:element(item,true)});assert.equal(out.audioSources[0].url,'https://v26-web.douyinvod.com/b');
  const hd=makeItem();hd.video.bitRateList=[
    {bitrate:500,playAddr:{urlList:['https://v26-web.douyinvod.com/low.mp4']}},
    {bitrate:2000,playAddr:{urlList:['https://v26-web.douyinvod.com/high.mp4']}},
  ];
  const hdOut=run({active:element(hd,true)});
  assert.equal(hdOut.videoSources[0].url,'https://v26-web.douyinvod.com/low.mp4');
  assert.equal(hdOut.bestVideoSources[0].url,'https://v26-web.douyinvod.com/high.mp4');
});

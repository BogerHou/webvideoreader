import test from 'node:test';
import assert from 'node:assert/strict';
import {ensureLocalService,callNative,nativeError,trustedPanel,NATIVE_HOST} from '../extension/connection.js';

function fixture(native){
 const saved=[],calls=[];
 const api={runtime:{id:'fixture',getURL:path=>'chrome-extension://fixture/'+path,sendNativeMessage:async(host,payload)=>{calls.push({host,payload});return native(payload);}},storage:{local:{set:async value=>saved.push(value)}}};
 return {api,saved,calls};
}
test('并发打开侧栏只唤起一次助手，连接码只保存到扩展本机存储',async()=>{
 let finish;const f=fixture(()=>new Promise(r=>finish=r));
 const a=ensureLocalService(f.api),b=ensureLocalService(f.api);
 finish({ok:true,token:'fixture-token-with-enough-characters',health:{ok:true}});
 assert.equal(await a,await b);assert.equal(f.calls.length,1);assert.equal(f.calls[0].host,NATIVE_HOST);
 assert.deepEqual(f.calls[0].payload,{command:'ensure'});assert.equal(f.saved.length,1);
});
test('助手缺失、拒绝或响应无效时不覆盖已保存连接信息，并可重试',async()=>{
 for(const failure of [()=>{throw Error('Specified native messaging host not found.');},()=>({ok:false,error:'仍有转写任务'}),()=>({ok:true,token:'bad'})]){
  const f=fixture(failure);await assert.rejects(ensureLocalService(f.api));assert.equal(f.saved.length,0);
 }
 const f=fixture(()=>({ok:true,token:'fixture-token-with-enough-characters',health:{ok:true}}));
 await ensureLocalService(f.api,{restart:true});assert.equal(f.calls[0].payload.command,'restart');
});
test('只有侧栏和大屏阅读页可调用助手；网站内容脚本和其他扩展不能获取连接码',()=>{
 const {api}=fixture();const sender={id:'fixture',url:api.runtime.getURL('panel.html')};
 assert.equal(trustedPanel(api,sender),true);
 assert.equal(trustedPanel(api,{...sender,tab:{id:1}}),false);
 assert.equal(trustedPanel(api,{id:'fixture',tab:{id:2},url:api.runtime.getURL('reader-view.html?id=123&view=split')}),true);
 assert.equal(trustedPanel(api,{id:'fixture',tab:{id:2},url:api.runtime.getURL('reader-view.html.evil')}),false);
 assert.equal(trustedPanel(api,{...sender,url:'https://www.douyin.com/'}),false);
 assert.equal(trustedPanel(api,{...sender,id:'other'}),false);
 assert.equal(trustedPanel(api,{}),false);
});
test('打开助手不改动连接码，错误给出可操作的安装和配对说明',async()=>{
 const f=fixture(()=>({ok:true}));await callNative(f.api,'open-app');assert.equal(f.saved.length,0);
 assert.match(nativeError(Error('host not found')).message,/安装/);
 assert.match(nativeError(Error('Access forbidden')).message,/配对/);
 assert.match(nativeError(Error('host has exited')).message,/启动/);
});
test('正在连接时不丢弃用户的 restart 请求',async()=>{
 let releaseEnsure;
 const f=fixture(payload=>{
  if(payload.command==='ensure')return new Promise(r=>releaseEnsure=r);
  return {ok:true,token:'restarted-token-with-enough-length',health:{ok:true}};
 });
 const first=ensureLocalService(f.api);
 const restart=ensureLocalService(f.api,{restart:true});
 releaseEnsure({ok:true,token:'initial-token-with-enough-length',health:{ok:true}});
 const [r1,r2]=await Promise.all([first,restart]);
 assert.equal(r1.token,'initial-token-with-enough-length');
 assert.equal(r2.token,'restarted-token-with-enough-length');
 assert.deepEqual(f.calls.map(c=>c.payload.command),['ensure','restart']);
});

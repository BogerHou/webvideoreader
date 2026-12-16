import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {extractYoutubeVideo} from '../extension/youtube.js';
import {platformForUrl, validVideoId, safeVideoUrl, platformLabel} from '../extension/platforms.js';

const vid = 'dQw4w9WgXcQ';

function makePlayer(videoId = vid, {live = false, captions = true} = {}) {
  return {
    videoDetails: {
      videoId,
      title: '测试 YouTube 视频',
      author: 'Test Channel',
      lengthSeconds: '185',
      isLiveContent: live,
      isLive: live,
    },
    captions: captions
      ? {
          playerCaptionsTracklistRenderer: {
            captionTracks: [
              {languageCode: 'en', kind: 'asr', baseUrl: 'https://www.youtube.com/api/timedtext?lang=en'},
              {languageCode: 'zh-Hans', baseUrl: 'https://www.youtube.com/api/timedtext?lang=zh-Hans'},
            ],
          },
        }
      : {},
  };
}

async function run({
  url = `https://www.youtube.com/watch?v=${vid}`,
  player = makePlayer(),
  includeSubtitles = false,
  safe = false,
  domTitle = 'Fallback Title - YouTube',
  fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      events: [
        {tStartMs: 1000, dDurationMs: 2500, segs: [{utf8: '你好世界'}]},
        {tStartMs: 4000, dDurationMs: 2000, segs: [{utf8: '字幕提取测试'}]},
      ],
    }),
  }),
} = {}) {
  const ctx = {
    location: {href: url},
    URL,
    document: {
      title: domTitle,
      querySelector: sel => {
        if (sel.includes('h1')) return {textContent: domTitle.replace(' - YouTube', '')};
        if (sel.includes('channel')) return {textContent: 'DOM Author'};
        if (sel === 'video') return {duration: 0};
        return null;
      },
    },
    window: {ytInitialPlayerResponse: player},
    fetch: fetchImpl,
  };
  return vm.runInNewContext(`(${extractYoutubeVideo.toString()})(${includeSubtitles}, ${safe})`, ctx);
}

test('YouTube URL 路由、视频 ID 与安全链接白名单验证', () => {
  assert.equal(platformForUrl(`https://www.youtube.com/watch?v=${vid}&t=12s`), 'youtube');
  assert.equal(platformForUrl(`https://www.youtube.com/shorts/${vid}`), 'youtube');
  assert.equal(platformForUrl('https://www.youtube.com/results?search_query=test'), null);
  assert.ok(validVideoId(`yt_${vid}`));
  assert.equal(validVideoId('yt_bad'), false);
  assert.equal(platformLabel({id: `yt_${vid}`}), 'YouTube');
  assert.equal(safeVideoUrl(`https://www.youtube.com/watch?v=${vid}`), `https://www.youtube.com/watch?v=${vid}`);
  assert.equal(safeVideoUrl('javascript:alert(1)'), '');
  assert.equal(safeVideoUrl('https://evil.example/video/1'), '');
});

test('YouTube 提取优先选择人工中文字幕并解析 json3 字幕', async () => {
  const fetched = [];
  const out = await run({
    includeSubtitles: true,
    fetchImpl: async u => {
      fetched.push(u);
      return {
        ok: true,
        json: async () => ({events: [{tStartMs: 2000, dDurationMs: 3000, segs: [{utf8: '第一句字幕'}]}]}),
      };
    },
  });
  assert.equal(out.id, `yt_${vid}`);
  assert.equal(out.platform, 'youtube');
  assert.equal(out.duration, 185);
  assert.equal(out.subtitles.length, 1);
  assert.equal(out.subtitles[0].text, '第一句字幕');
  assert.match(fetched[0], /lang=zh-Hans.*fmt=json3/);
});

test('YouTube SPA 切换未刷新 ytInitialPlayerResponse 时不取旧视频时长，标记探测', async () => {
  const out = await run({
    url: `https://www.youtube.com/shorts/${vid}`,
    player: makePlayer('otherVideo1'),
    domTitle: 'New Short Title - YouTube',
    includeSubtitles: true,
  });
  assert.equal(out.id, `yt_${vid}`);
  assert.equal(out.title, 'New Short Title');
  assert.equal(out.needsUrlProbe, true);
  assert.equal(out.subtitles.length, 0);
});

test('YouTube 直播拦截及 safe=true 返回结构化错误而非抛未捕获异常', async () => {
  await assert.rejects(run({player: makePlayer(vid, {live: true})}), /直播/);
  const res = await run({player: makePlayer(vid, {live: true}), safe: true});
  assert.match(res.__extractError, /直播/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {extractXVideo} from '../extension/x.js';
import {platformForUrl, validVideoId, safeVideoUrl} from '../extension/platforms.js';

function runX({url = 'https://x.com/elonmusk/status/1876543210987654321', tweetText = '测试 X 视频帖子', title = 'Elon on X: test / X', duration = 42, safe = false} = {}) {
  const document = {
    title,
    querySelector: sel => {
      if (sel === 'article [data-testid="tweetText"]') return tweetText ? {textContent: tweetText} : null;
      if (sel === 'article video, video') return duration ? {duration} : null;
      return null;
    },
  };
  return vm.runInNewContext(`(${extractXVideo.toString()})(false, ${safe})`, {
    location: new URL(url),
    document,
    URL,
  });
}

test('X URL 路由、视频 ID 与安全链接白名单验证', () => {
  assert.equal(platformForUrl('https://x.com/openai/status/1876543210987654321'), 'x');
  assert.equal(platformForUrl('https://twitter.com/openai/status/1876543210987654321?s=20'), 'x');
  assert.equal(platformForUrl('https://x.com/i/web/status/1876543210987654321'), 'x');
  assert.equal(platformForUrl('https://x.com/home'), null);
  assert.equal(platformForUrl('https://x.com.evil.test/openai/status/1876543210987654321'), null);
  assert.equal(validVideoId('x_1876543210987654321'), true);
  assert.equal(validVideoId('x_abc'), false);
  assert.equal(safeVideoUrl('https://x.com/openai/status/1876543210987654321'), 'https://x.com/openai/status/1876543210987654321');
  assert.equal(safeVideoUrl('https://twitter.com/openai/status/1876543210987654321'), 'https://twitter.com/openai/status/1876543210987654321');
});

test('extractXVideo 提取状态 ID、标题、作者与时长', () => {
  const out = runX();
  assert.equal(out.id, 'x_1876543210987654321');
  assert.equal(out.platform, 'x');
  assert.equal(out.url, 'https://x.com/elonmusk/status/1876543210987654321');
  assert.equal(out.author, '@elonmusk');
  assert.equal(out.title, '测试 X 视频帖子');
  assert.equal(out.duration, 42);
  assert.equal(out.needsUrlProbe, false);

  const webI = runX({url: 'https://x.com/i/web/status/1876543210987654321', duration: 0});
  assert.equal(webI.url, 'https://x.com/i/status/1876543210987654321');
  assert.equal(webI.needsUrlProbe, true);
});

test('extractXVideo 拦截非帖子页面且 safe=true 返回结构化错误', () => {
  assert.throws(() => runX({url: 'https://x.com/home'}), /status/);
  const safeErr = runX({url: 'https://x.com/home', safe: true});
  assert.match(safeErr.__extractError, /status/);
});

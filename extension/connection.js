export const NATIVE_HOST = 'com.videotranscript.helper';
let connecting = null;
let restarting = null;

export function nativeError(error) {
  const message = String(error?.message || error || '');
  if (/not found|not registered|does not exist/i.test(message)) return new Error('请先打开“视频文字稿助手.app”，完成一次安装配置，再点击连接。');
  if (/forbidden|permission|access/i.test(message)) return new Error('助手尚未配对此扩展，请打开助手，点击“完成安装并连接”。');
  if (/timeout/i.test(message)) return new Error('本机助手响应超时，请打开“视频文字稿助手.app”检查状态。');
  if (/exited|failed to start|disconnected/i.test(message)) return new Error('本机助手未能启动，请重新打开“视频文字稿助手.app”检查状态。');
  return new Error('暂时无法连接本机助手。请打开助手检查状态，再点击连接。');
}

export async function callNative(api, command, timeoutMs = 25000) {
  let response;
  let timer;
  try {
    const sendPromise = api.runtime.sendNativeMessage(NATIVE_HOST, {command});
    if (timeoutMs > 0) {
      response = await Promise.race([
        sendPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('native timeout')), timeoutMs);
        }),
      ]);
    } else {
      response = await sendPromise;
    }
  } catch (e) {
    throw nativeError(e);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!response?.ok) throw new Error(response?.error || '本机助手返回了无效响应，请重新打开助手检查。');
  if (['ensure', 'restart'].includes(command)) {
    if (typeof response.token !== 'string' || response.token.length < 20 || !response.health?.ok) {
      throw new Error('本机助手的连接信息不完整，请重新打开助手检查。');
    }
    await api.storage.local.set({readerToken: response.token});
  }
  return response;
}

export function ensureLocalService(api, {restart = false} = {}) {
  if (restart) {
    if (restarting) return restarting;
    const task = (async () => {
      if (connecting) await connecting.catch(() => {});
      return callNative(api, 'restart');
    })();
    restarting = task;
    task.then(() => {restarting = null;}, () => {restarting = null;});
    return task;
  }
  if (restarting) return restarting;
  if (connecting) return connecting;
  const task = callNative(api, 'ensure');
  connecting = task;
  task.then(() => {connecting = null;}, () => {connecting = null;});
  return task;
}

// A website content script must never gain native access or receive a token.
export function trustedPanel(api, sender) {
  if (sender?.id !== api.runtime.id || typeof sender.url !== 'string') return false;
  if (!sender.tab && sender.url === api.runtime.getURL('panel.html')) return true;
  try {
    const expected = new URL(api.runtime.getURL('reader-view.html'));
    const actual = new URL(sender.url);
    return actual.origin === expected.origin && actual.pathname === expected.pathname;
  } catch {
    return false;
  }
}

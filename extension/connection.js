export const NATIVE_HOST = 'com.videotranscript.helper';
let connecting = null;

export function nativeError(error) {
  const message = String(error?.message || error || '');
  if (/not found|not registered|does not exist/i.test(message)) return new Error('请先打开“视频文字稿助手.app”，完成一次安装配置，再点击连接。');
  if (/forbidden|permission|access/i.test(message)) return new Error('助手尚未配对此扩展，请打开助手，点击“完成安装并连接”。');
  if (/exited|failed to start|disconnected/i.test(message)) return new Error('本机助手未能启动，请重新打开“视频文字稿助手.app”检查状态。');
  return new Error('暂时无法连接本机助手。请打开助手检查状态，再点击连接。');
}

export async function callNative(api, command) {
  let response;
  try { response = await api.runtime.sendNativeMessage(NATIVE_HOST, {command}); }
  catch (e) { throw nativeError(e); }
  if (!response?.ok) throw new Error(response?.error || '本机助手返回了无效响应，请重新打开助手检查。');
  if (['ensure', 'restart'].includes(command)) {
    if (typeof response.token !== 'string' || response.token.length < 20 || !response.health?.ok) throw new Error('本机助手的连接信息不完整，请重新打开助手检查。');
    await api.storage.local.set({readerToken: response.token});
  }
  return response;
}

export function ensureLocalService(api, {restart = false} = {}) {
  if (connecting) return connecting;
  const task = callNative(api, restart ? 'restart' : 'ensure');
  connecting = task;
  task.then(() => {connecting = null;}, () => {connecting = null;});
  return task;
}

// A website content script must never gain native access or receive a token.
export function trustedPanel(api, sender) {
  return sender?.id === api.runtime.id && !sender.tab && sender.url === api.runtime.getURL('panel.html');
}

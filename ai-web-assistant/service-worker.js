/**
 * service-worker.js —— 后台服务脚本
 * 职责：安装时初始化默认配置、处理扩展内部的轻量消息。
 * 注意：不做任何网络请求，不读取对话内容。
 */
(function () {
  'use strict';

  // 默认配置：所有开关都可在侧边栏中修改，保存在 storage.local
  const DEFAULT_SETTINGS = {
    shortcuts: {
      newChat: 'Ctrl+Alt+N',
      clearInput: 'Ctrl+Alt+K',
      focusSend: 'Ctrl+Alt+Enter'
    },
    autoFold: true,
    autoScroll: true,
    hideRecommend: true,
    foldThreshold: 1200,
    theme: 'light'
  };

  // 首次安装 / 更新时写入默认配置（已存在的不覆盖）
  chrome.runtime.onInstalled.addListener(() => {
    chrome.storage.local.get(['settings'], (res) => {
      if (!res.settings) {
        chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
      } else {
        chrome.storage.local.set({
          settings: Object.assign({}, DEFAULT_SETTINGS, res.settings)
        });
      }
    });
  });

  // 处理来自侧边栏弹窗或内容脚本的轻量消息
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.channel !== 'AIA_MSG') return false;

    if (message.action === 'GET_DEFAULTS') {
      sendResponse({ ok: true, data: DEFAULT_SETTINGS });
      return true;
    }
    return false;
  });
})();

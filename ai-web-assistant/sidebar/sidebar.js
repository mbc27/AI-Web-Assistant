/**
 * sidebar/sidebar.js —— 侧边栏界面逻辑
 * 职责：管理收藏 / 模板 / 片段 / 设置，并与当前页面的内容脚本通信。
 * 说明：数据库操作统一调用 assets/db.js（扩展页面上下文），不在本文件直接写 IndexedDB。
 */
(function () {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const IS_IFRAME = window.parent !== window;
  const CHANNEL = 'AIA_MSG';
  const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;

  const DEFAULT_SETTINGS = {
    shortcuts: { newChat: 'Ctrl+Alt+N', clearInput: 'Ctrl+Alt+K', focusSend: 'Ctrl+Alt+Enter' },
    autoFold: true,
    autoScroll: true,
    hideRecommend: true,
    shiftPage: true,
    foldThreshold: 1200,
    theme: 'light'
  };

  // 内置模板：首次使用时写入 IndexedDB
  const BUILTIN_TEMPLATES = [
    { id: 'builtin_code', name: '编程实现', body: '请用{{语言}}实现以下功能：{{需求}}。要求代码简洁、关键处带注释，并给出时间复杂度分析。' },
    { id: 'builtin_debug', name: '代码调试', body: '下面是一段{{语言}}代码，运行时出现{{错误现象}}。请定位原因并给出修复后的完整代码：\n```{{语言}}\n{{代码片段}}\n```' },
    { id: 'builtin_review', name: '代码审查', body: '请审查以下{{语言}}代码，从可读性、性能、安全性三个方面列出问题并给出改进建议：\n{{代码片段}}' },
    { id: 'builtin_write', name: '写作润色', body: '请将以下文字润色为{{风格}}风格，保持原意，控制在{{字数}}字以内：\n{{原文}}' },
    { id: 'builtin_paper', name: '论文大纲', body: '围绕主题《{{主题}}》，请给出论文大纲，包含摘要、引言、{{章节数}}个核心章节与结论，并说明每章写作要点。' },
    { id: 'builtin_sql', name: 'SQL 生成', body: '根据需求生成{{数据库}}查询语句：{{需求}}。请同时给出语句说明与索引建议。' },
    { id: 'builtin_regex', name: '正则生成', body: '请生成一个匹配{{匹配目标}}的正则表达式，并给出 3 个测试用例与说明。' }
  ];

  const DB = window.AIAssistantDB;

  const state = {
    settings: Object.assign({}, DEFAULT_SETTINGS),
    conversations: [],
    allConversations: [],
    templates: [],
    snippets: [],
    folders: [],
    selected: new Set(),
    keyword: '',
    siteFilter: '',
    folderFilter: '',
    site: null,
    pageReady: false,
    token: null
  };

  let pendingId = 0;
  const pending = new Map();
  let toastTimer = null;
  let diag = null;
  let pageReady = false;

  /* ---------------- 通用工具 ---------------- */

  function storageGet(keys) {
    return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
  }
  function storageSet(obj) {
    return new Promise((resolve) => chrome.storage.local.set(obj, resolve));
  }
  function escapeHTML(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }
  function uid(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }
  function fmtTime(ts) {
    const d = new Date(ts || Date.now());
    return d.toLocaleString('zh-CN', { hour12: false });
  }
  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
  }
  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function cleanText(text) {
    return String(text || '')
      .replace(/\u200b/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /* ---------------- 与内容脚本通信 ---------------- */

  /**
   * 向当前页面发送动作。
   * - 内嵌 iframe 模式：使用 postMessage（带会话令牌校验）
   * - 工具栏弹窗模式：使用 chrome.tabs.sendMessage
   */
  function sendToPage(action, payload) {
    const id = 'r' + (++pendingId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('页面未响应，请确认当前是已适配的 AI 站点'));
      }, 8000);

      pending.set(id, { resolve, reject, timer });

      if (IS_IFRAME) {
        window.parent.postMessage({
          channel: CHANNEL, token: state.token, id, direction: 'toPage', action, payload: payload || {}
        }, '*');
      } else {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          const tab = tabs && tabs[0];
          if (!tab) {
            clearTimeout(timer);
            pending.delete(id);
            reject(new Error('未找到活动标签页'));
            return;
          }
          chrome.tabs.sendMessage(tab.id, {
            channel: CHANNEL, id, direction: 'toPage', action, payload: payload || {}
          }, (res) => {
            clearTimeout(timer);
            pending.delete(id);
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else if (res && res.ok) {
              resolve(res.data);
            } else {
              reject(new Error(res && res.error ? res.error : '页面处理失败'));
            }
          });
        });
      }
    });
  }

  /** 处理页面主动通知（收藏 / 片段 / 诊断 / 提示） */
  function handleNotification(msg) {
    if (msg.action === 'DIAG') {
      diag = msg.payload;
      renderDiag();
    } else if (msg.action === 'SAVE_CONVERSATIONS') {
      saveConversations(msg.payload).then((res) => {
        if (!res) return;
        const n = msg.payload.length;
        if (res.added > 0) {
          toast(res.dup > 0 ? '已收藏 ' + res.added + ' 条（' + res.dup + ' 条已存在，未重复保存）' : '已收藏 ' + res.added + ' 条对话');
        } else {
          toast('该对话已收藏过，未重复保存');
        }
        void n;
      });
    } else if (msg.action === 'SAVE_SNIPPET') {
      addSnippet(msg.payload).then(() => toast('代码已保存到片段库'));
    } else if (msg.action === 'TOAST') {
      toast(msg.payload.message || '操作完成');
    }
  }

  /** 接收来自内容脚本的初始化、响应与主动通知 */
  window.addEventListener('message', (event) => {
    if (!IS_IFRAME) return;
    // 来源校验依赖随机令牌（token），无需严格比对 event.source
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'fromPage') return;
    if (msg.token !== state.token && msg.action !== 'INIT') return;

    if (msg.action === 'INIT') {
      state.token = msg.payload.token;
      state.site = { id: msg.payload.siteId, name: msg.payload.siteName, ready: msg.payload.ready };
      state.pageReady = true;
      pageReady = true;
      const status = msg.payload.ready ? '已连接：' + msg.payload.siteName : '已连接（站点待适配）：' + msg.payload.siteName;
      $('#site-status').textContent = status;
      $('#close-panel').classList.remove('hidden');
      if (!msg.payload.ready) {
        diag = { pending: true };
        renderDiag();
      }
      applyOptionsToPage();
      updateSiteOptions(); // 当前连接的站点即使还没收藏，也加入筛选下拉框
      return;
    }

    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error || '页面处理失败'));
      return;
    }

    handleNotification(msg);
  });

  /** 接收内容脚本通过扩展内部广播发出的通知（兼容工具栏 popup 模式） */
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'fromPage' || !msg.broadcast) return false;
    handleNotification(msg);
    sendResponse({ ok: true });
    return true;
  });

  /**
   * 实时数据同步：任何侧边栏实例（其他标签页 / popup）写数据库后都会递增 dataVersion，
   * 这里收到变化立即刷新列表，并把已收藏 id 推送给当前页面同步按钮状态。
   */
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.dataVersion) return;
    refreshAll().then(() => syncSavedIds());
  });

  /** 标签页从后台切回时再刷新一次，兜底覆盖事件丢失的情况 */
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.settings) refreshAll().then(() => syncSavedIds());
  });

  /* ---------------- 数据库业务 ---------------- */

  function refreshAll() {
    return Promise.all([
      DB.queryConversations({
        keyword: state.keyword,
        siteId: state.siteFilter,
        folder: state.folderFilter
      }),
      DB.getAll(DB.STORES.conversations), // 全量，用于站点/文件夹筛选选项
      DB.getAll(DB.STORES.templates),
      DB.getAll(DB.STORES.snippets)
    ]).then(([conversations, allConversations, templates, snippets]) => {
      state.allConversations = allConversations;
      state.conversations = conversations; // queryConversations 已按时间降序
      state.templates = templates;
      state.snippets = snippets.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      renderConversations();
      renderTemplates();
      renderSnippets();
      updateSiteOptions();
      updateFolderOptions();
    });
  }

  /** 站点筛选：自动列出所有已收藏站点 + 当前连接的站点（有数据即出现） */
  function updateSiteOptions() {
    const select = $('#filter-site');
    if (!select) return;
    const current = select.value;
    const map = new Map(); // siteId -> siteName
    (state.allConversations || state.conversations).forEach((c) => {
      const id = c.siteId || '';
      if (id && !map.has(id)) map.set(id, c.siteName || id);
    });
    // 当前连接的站点也加入（即使还没收藏）
    if (state.site && state.site.id && !map.has(state.site.id)) {
      map.set(state.site.id, state.site.name || state.site.id);
    }
    const sites = Array.from(map.entries()).sort((a, b) => a[1].localeCompare(b[1], 'zh-CN'));
    select.innerHTML = '<option value="">全部站点</option>' +
      sites.map(([id, name]) => `<option value="${escapeHTML(id)}">${escapeHTML(name)}</option>`).join('');
    select.value = current;
  }

  function saveConversations(list) {
    // 过滤无效记录：提问缺失、回答缺失，或问答被抓成同一段内容（站点适配错误时会出现）
    const records = (list || [])
      .filter((c) => {
        const q = String(c.question || '').trim();
        const a = String(c.answer || '').trim();
        return q && a && q !== a;
      })
      .map((c) => Object.assign({}, c, {
        id: c.id || uid('conv'),
        createdAt: c.createdAt || Date.now(),
        folder: c.folder || '默认',
        tags: c.tags || []
      }));
    if (!records.length) return Promise.resolve({ added: 0, dup: 0 });
    return DB.getAll(DB.STORES.conversations).then((existing) => {
      // 双重去重：相同 id，或相同「站点 + 提问 + 回答」内容（兼容旧随机 id 数据）
      const keyOf = (c) => [c.siteId || c.siteName || '', norm(c.question), norm(c.answer)].join('\u0001');
      const existKeys = new Set(existing.map(keyOf));
      const added = [], dup = [];
      const batchKeys = new Set();
      records.forEach((r) => {
        const k = keyOf(r);
        if (existKeys.has(k) || batchKeys.has(k)) { dup.push(r); return; }
        batchKeys.add(k);
        // 已存在同 id 但内容不同的旧记录会被 put 覆盖；内容相同则视为重复
        added.push(r);
      });
      if (!added.length) return { added: 0, dup: dup.length };
      return DB.putMany(DB.STORES.conversations, added).then(() => ({ added: added.length, dup: dup.length }));
    }).then((res) => {
      syncSavedIds();
      return refreshAll().then(() => res);
    });
  }

  function norm(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

  /** 把当前已保存的全部对话 id 推送给页面，收藏按钮据此显示「已收藏」并禁用 */
  function syncSavedIds() {
    DB.getAll(DB.STORES.conversations).then((list) => {
      notifyPage('MARK_SAVED', { ids: list.map((c) => c.id) });
    });
  }

  /** 向当前标签页的内容脚本发送通知（iframe 直发，popup 经 tabs） */
  function notifyPage(action, payload) {
    if (IS_IFRAME) {
      window.parent.postMessage({
        channel: CHANNEL, token: state.token, direction: 'toPage', action, payload: payload || {}
      }, '*');
    } else {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs && tabs[0]) {
          chrome.tabs.sendMessage(tabs[0].id, { channel: CHANNEL, direction: 'toPage', action, payload: payload || {} }, () => {
            void chrome.runtime.lastError;
          });
        }
      });
    }
  }

  /** 基于代码内容生成稳定 id，避免 iframe/popup 双实例重复存入相同片段 */
  function snippetId(code, language) {
    let h = 5381;
    const s = String(language || '') + '\n' + String(code || '');
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return 'snip_' + (h >>> 0).toString(36);
  }

  function addSnippet(data) {
    const code = cleanText(data.code || '');
    const language = data.language || 'text';
    if (!code) return Promise.resolve();
    const record = {
      id: snippetId(code, language),
      language,
      note: data.note || '',
      code,
      siteId: data.siteId || '',
      siteName: data.siteName || '',
      createdAt: Date.now()
    };
    // 已存在时保留原创建时间，补全缺失的来源站点信息
    return DB.getAll(DB.STORES.snippets).then((list) => {
      const old = list.find((x) => x.id === record.id);
      if (old) {
        record.createdAt = old.createdAt;
        if (!record.siteName && old.siteName) record.siteName = old.siteName;
        if (!record.siteId && old.siteId) record.siteId = old.siteId;
      }
      return DB.put(DB.STORES.snippets, record);
    }).then(refreshAll);
  }

  /** 渲染站点适配诊断信息 */
  function renderDiag() {
    const box = $('#diag-box');
    const content = $('#diag-content');
    if (!diag) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    if (diag.pending) {
      content.innerHTML = '⚠️ 当前站点尚未采集真实 DOM，抓取功能未启用。<br>模板与本地数据管理可正常使用。请按说明文档采集 DOM 后补充适配。';
      return;
    }
    content.innerHTML = [
      '消息节点：<b>' + (diag.messages || 0) + '</b> 个',
      '用户消息：<b>' + (diag.userMsgs || 0) + '</b> 条',
      '助手消息：<b>' + (diag.assistantMsgs || 0) + '</b> 条',
      '配对对话：<b>' + (diag.pairs || 0) + '</b> 轮',
      '代码块：<b>' + (diag.codeBlocks || 0) + '</b> 个'
    ].join(' ｜ ') +
    (diag.samples && diag.samples.length
      ? '<br><span style="opacity:.75">样本（角色 / 问 / 答）：</span>' + diag.samples.map((s) =>
          '<br><span style="color:' + (s.role === 'user' ? '#2563eb' : s.role === 'assistant' ? '#059669' : '#999') + '">[' + escapeHTML(s.role || '?') + ']</span>'
          + ' 问:' + escapeHTML(s.q || '∅') + ' 答:' + escapeHTML(s.a || '∅')
        ).join('')
      : '') +
    (diag.shiftInfo
      ? '<br><span style="opacity:.75">页面左移：</span>展开=' + (diag.shiftInfo.open ? '是' : '否')
        + ' 开关=' + (diag.shiftInfo.setting ? '开' : '关')
        + ' class=' + (diag.shiftInfo.htmlClass ? '已加' : '未加')
        + ' 变量=' + escapeHTML(diag.shiftInfo.shiftVar || '无')
        + '<br><span style="opacity:.75">body：</span>' + escapeHTML(diag.shiftInfo.bodyPosition)
        + ' overflow=' + escapeHTML(diag.shiftInfo.bodyOverflow)
        + ' transform=' + escapeHTML(diag.shiftInfo.bodyMarginRight)
        + ' width=' + escapeHTML(diag.shiftInfo.bodyWidth)
        + '<br><span style="opacity:.75">子元素：</span>' + escapeHTML(diag.shiftInfo.children.join(' ｜ '))
      : '') +
    (diag.pairs === 0 ? '<br>⚠️ 未抓到对话，可能页面未加载完成或适配器需更新。' : '');
  }

  /* ---------------- 渲染：对话 ---------------- */

  function renderConversations() {
    const box = $('#chat-list');
    const list = state.conversations;
    $('#chat-count').textContent = '共 ' + list.length + ' 条';

    if (!list.length) {
      box.innerHTML = '<div class="aia-empty">暂无收藏。点击“收藏当前页”或页面上的“★ 收藏”按钮。</div>';
      return;
    }

    box.innerHTML = list.map((c) => `
      <div class="aia-item aia-conv-card" data-id="${escapeHTML(c.id)}">
        <div class="aia-conv-main">
          <div class="aia-conv-row aia-conv-q">
            <span class="aia-row-tag">问</span>
            <span class="aia-conv-text">${escapeHTML(c.question || c.title || '未命名对话')}</span>
          </div>
          <div class="aia-conv-row aia-conv-a">
            <span class="aia-row-tag aia-row-tag-a">答</span>
            <span class="aia-conv-text">${escapeHTML(c.answer || '')}</span>
          </div>
          <div class="aia-conv-meta">
            <input type="checkbox" class="aia-checkbox aia-select-conv" data-id="${escapeHTML(c.id)}" ${state.selected.has(c.id) ? 'checked' : ''}>
            <span class="aia-badge">${escapeHTML(c.siteName || c.siteId || '未知站点')}</span>
            <span class="aia-conv-time">${escapeHTML(fmtTime(c.createdAt))}</span>
            ${(c.tags || []).map((t) => `<span class="aia-tag">${escapeHTML(t)}</span>`).join('')}
          </div>
        </div>
        <div class="aia-conv-side">
          <button class="aia-link aia-act-view" data-id="${escapeHTML(c.id)}">查看</button>
          <button class="aia-link aia-act-edit" data-id="${escapeHTML(c.id)}">编辑</button>
          <button class="aia-link aia-act-md" data-id="${escapeHTML(c.id)}">复制MD</button>
          <button class="aia-link aia-act-del" data-id="${escapeHTML(c.id)}">删除</button>
        </div>
      </div>`).join('');

    $$('.aia-select-conv', box).forEach((el) => {
      el.addEventListener('change', () => {
        if (el.checked) state.selected.add(el.dataset.id);
        else state.selected.delete(el.dataset.id);
      });
    });
    $$('.aia-act-view', box).forEach((el) => (el.onclick = () => openConversationViewer(el.dataset.id)));
    $$('.aia-act-edit', box).forEach((el) => (el.onclick = () => openConversationEditor(el.dataset.id)));
    $$('.aia-act-md', box).forEach((el) => (el.onclick = () => {
      const c = state.conversations.find((x) => x.id === el.dataset.id);
      if (c) {
        copyText(buildMarkdown([c], $('#export-mode').value)).then(() => toast('Markdown 已复制'));
      }
    }));
    $$('.aia-act-del', box).forEach((el) => (el.onclick = () => {
      DB.remove(DB.STORES.conversations, el.dataset.id).then(() => {
        state.selected.delete(el.dataset.id);
        refreshAll();
        toast('已取消收藏');
      });
    }));
  }

  /** 生成整洁的 Markdown，自动清理多余空行 */
  function buildMarkdown(items, mode) {
    const blocks = items.map((c) => {
      const title = '# ' + (c.title || '未命名对话');
      const meta = '> 站点：' + (c.siteName || c.siteId || '未知') + ' ｜ 时间：' + fmtTime(c.createdAt);
      const q = cleanText(c.question || '');
      const a = cleanText(c.answer || '');
      const body = mode === 'answer' ? a : '## 问\n\n' + q + '\n\n## 答\n\n' + a;
      return title + '\n\n' + meta + '\n\n' + body;
    });
    return blocks.join('\n\n---\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  /** 扩展页面内的剪贴板复制 */
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    }
    return fallbackCopy(text);
  }
  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* 忽略 */ }
    ta.remove();
    return Promise.resolve();
  }

  /* ---------------- 渲染：模板 ---------------- */

  function extractVariables(text) {
    const found = String(text || '').match(/\{\{[^{}]+\}\}/g) || [];
    return Array.from(new Set(found.map((s) => s.slice(2, -2).trim()))).filter(Boolean);
  }

  function renderTemplates() {
    const box = $('#template-list');
    if (!state.templates.length) {
      box.innerHTML = '<div class="aia-empty">暂无模板，点击“新建模板”开始。</div>';
      return;
    }
    box.innerHTML = state.templates.map((t) => {
      const vars = extractVariables(t.body);
      return `
        <div class="aia-item" data-id="${escapeHTML(t.id)}">
          <div class="flex items-center justify-between">
            <span class="aia-item-title">${escapeHTML(t.name)}</span>
            <span class="aia-badge">${vars.length} 个变量</span>
          </div>
          <div class="aia-preview mt-1">${escapeHTML(t.body)}</div>
          <div class="flex gap-2 mt-2 flex-wrap">
            <button class="aia-link aia-tpl-use" data-id="${escapeHTML(t.id)}">使用</button>
            <button class="aia-link aia-tpl-edit" data-id="${escapeHTML(t.id)}">编辑</button>
            <button class="aia-link aia-tpl-del" data-id="${escapeHTML(t.id)}">删除</button>
          </div>
        </div>`;
    }).join('');

    $$('.aia-tpl-use', box).forEach((el) => (el.onclick = () => useTemplate(el.dataset.id)));
    $$('.aia-tpl-edit', box).forEach((el) => (el.onclick = () => openTemplateEditor(el.dataset.id)));
    $$('.aia-tpl-del', box).forEach((el) => (el.onclick = () => {
      DB.remove(DB.STORES.templates, el.dataset.id).then(refreshAll);
    }));
  }

  function useTemplate(id) {
    const tpl = state.templates.find((t) => t.id === id);
    if (!tpl) return;
    const vars = extractVariables(tpl.body);
    if (!vars.length) {
      fillInput(tpl.body);
      return;
    }
    const bodyHTML = vars.map((v) => `
      <label class="aia-var-label">${escapeHTML(v)}</label>
      <input type="text" class="aia-var-input" data-var="${escapeHTML(v)}" placeholder="请输入 ${escapeHTML(v)}">
    `).join('');
    openModal('填写模板变量', bodyHTML, [
      { label: '填入输入框', onClick: () => {
          let result = tpl.body;
          $$('.aia-var-input').forEach((inp) => {
            const value = inp.value || '';
            result = result.split('{{' + inp.dataset.var + '}}').join(value);
          });
          closeModal();
          fillInput(result);
        } },
      { label: '取消', className: 'aia-btn-ghost', onClick: closeModal }
    ]);
  }

  function fillInput(text) {
    sendToPage('FILL_INPUT', { text })
      .then(() => toast('已填入输入框，请检查后自行发送'))
      .catch((err) => toast(err.message));
  }

  function openTemplateEditor(id) {
    const tpl = state.templates.find((t) => t.id === id);
    const bodyHTML = `
      <label class="aia-var-label">模板名称</label>
      <input type="text" id="tpl-name" value="${escapeHTML(tpl ? tpl.name : '')}" placeholder="例如：周报生成">
      <label class="aia-var-label">模板内容（使用 {{变量名}} 表示占位符）</label>
      <textarea id="tpl-body" placeholder="请输入模板内容…">${escapeHTML(tpl ? tpl.body : '')}</textarea>
    `;
    openModal(tpl ? '编辑模板' : '新建模板', bodyHTML, [
      { label: '保存', onClick: () => {
          const name = $('#tpl-name').value.trim();
          const body = $('#tpl-body').value;
          if (!name || !body) { toast('名称和内容不能为空'); return; }
          const record = {
            id: tpl ? tpl.id : uid('tpl'),
            name, body,
            createdAt: tpl ? tpl.createdAt : Date.now()
          };
          DB.put(DB.STORES.templates, record).then(() => {
            closeModal();
            refreshAll();
            toast('模板已保存');
          });
        } },
      { label: '取消', className: 'aia-btn-ghost', onClick: closeModal }
    ]);
  }

  /* ---------------- 渲染：片段 ---------------- */

  function renderSnippets() {
    const box = $('#snippet-list');
    if (!state.snippets.length) {
      box.innerHTML = '<div class="aia-empty">暂无代码片段。</div>';
      return;
    }
    box.innerHTML = state.snippets.map((s) => `
      <div class="aia-item" data-id="${escapeHTML(s.id)}">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-1">
            <span class="aia-badge">${escapeHTML(s.language || 'text')}</span>
            ${s.siteName ? `<span class="aia-badge aia-badge-site">来源：${escapeHTML(s.siteName)}</span>` : ''}
          </div>
          <span class="text-xs text-slate-400">${escapeHTML(fmtTime(s.createdAt))}</span>
        </div>
        ${s.note ? `<div class="text-xs text-slate-500 dark:text-slate-400 mt-1">${escapeHTML(s.note)}</div>` : ''}
        <pre class="aia-preview mt-1">${escapeHTML(s.code)}</pre>
        <div class="flex gap-2 mt-2">
          <button class="aia-link aia-snip-view" data-id="${escapeHTML(s.id)}">查看</button>
          <button class="aia-link aia-snip-copy" data-id="${escapeHTML(s.id)}">复制</button>
          <button class="aia-link aia-snip-del" data-id="${escapeHTML(s.id)}">删除</button>
        </div>
      </div>`).join('');

    $$('.aia-snip-view', box).forEach((el) => (el.onclick = () => {
      const s = state.snippets.find((x) => x.id === el.dataset.id);
      if (!s) return;
      const bodyHTML = `
        <div class="aia-viewer">
          <div class="aia-viewer-meta">
            <span class="aia-badge">${escapeHTML(s.language || 'text')}</span>
            ${s.siteName ? `<span class="aia-badge aia-badge-site">来源：${escapeHTML(s.siteName)}</span>` : ''}
            <span>${escapeHTML(fmtTime(s.createdAt))}</span>
          </div>
          ${s.note ? `<div class="aia-viewer-text">${escapeHTML(s.note)}</div>` : ''}
          <div class="aia-viewer-code-wrap">
            <div class="aia-viewer-code-head"><span>${escapeHTML(s.language || 'text')}</span></div>
            <pre class="aia-viewer-code"><code>${escapeHTML(s.code)}</code></pre>
          </div>
        </div>`;
      openModal('查看代码片段', bodyHTML, [
        { label: '复制', onClick: () => copyText(s.code).then(() => toast('代码已复制')) },
        { label: '关闭', className: 'aia-btn-ghost', onClick: closeModal }
      ]);
    }));
    $$('.aia-snip-copy', box).forEach((el) => (el.onclick = () => {
      const s = state.snippets.find((x) => x.id === el.dataset.id);
      if (s) copyText(s.code).then(() => toast('代码已复制'));
    }));
    $$('.aia-snip-del', box).forEach((el) => (el.onclick = () => {
      DB.remove(DB.STORES.snippets, el.dataset.id).then(refreshAll);
    }));
  }

  /* ---------------- 设置 ---------------- */

  function renderSettings() {
    const s = state.settings;
    $('#set-newchat').value = s.shortcuts.newChat;
    $('#set-clear').value = s.shortcuts.clearInput;
    $('#set-send').value = s.shortcuts.focusSend;
    $('#set-autofold').checked = !!s.autoFold;
    $('#set-autoscroll').checked = !!s.autoScroll;
    $('#set-hiderecommend').checked = !!s.hideRecommend;
    $('#set-shiftpage').checked = s.shiftPage !== false;
    $('#set-threshold').value = s.foldThreshold;
  }

  function collectSettings() {
    return {
      shortcuts: {
        newChat: $('#set-newchat').value.trim() || DEFAULT_SETTINGS.shortcuts.newChat,
        clearInput: $('#set-clear').value.trim() || DEFAULT_SETTINGS.shortcuts.clearInput,
        focusSend: $('#set-send').value.trim() || DEFAULT_SETTINGS.shortcuts.focusSend
      },
      autoFold: $('#set-autofold').checked,
      autoScroll: $('#set-autoscroll').checked,
      hideRecommend: $('#set-hiderecommend').checked,
      shiftPage: $('#set-shiftpage').checked,
      foldThreshold: Math.max(200, Number($('#set-threshold').value) || 1200),
      theme: state.settings.theme
    };
  }

  function applyOptionsToPage() {
    if (state.pageReady) {
      sendToPage('APPLY_OPTIONS', state.settings).catch(() => {});
    }
  }

  function persistSettings(next) {
    state.settings = next;
    return storageSet({ settings: next }).then(() => {
      applyOptionsToPage();
      toast('设置已保存');
    });
  }

  /* ---------------- 弹窗 ---------------- */

  function openModal(title, bodyHTML, buttons) {
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = bodyHTML;
    const footer = $('#modal-footer');
    footer.innerHTML = '';
    (buttons || []).forEach((b) => {
      const btn = document.createElement('button');
      btn.className = 'aia-btn ' + (b.className || '');
      btn.textContent = b.label;
      btn.onclick = b.onClick;
      footer.appendChild(btn);
    });
    $('#modal-mask').classList.remove('hidden');
  }
  function closeModal() {
    $('#modal-mask').classList.add('hidden');
  }

  function openConversationEditor(id) {
    const c = state.conversations.find((x) => x.id === id);
    if (!c) return;
    const folderOptions = state.folders.map((f) =>
      `<option value="${escapeHTML(f)}" ${f === c.folder ? 'selected' : ''}>${escapeHTML(f)}</option>`
    ).join('');
    const bodyHTML = `
      <label class="aia-var-label">文件夹</label>
      <select id="conv-folder" class="aia-select w-full">${folderOptions}</select>
      <label class="aia-var-label">标签（多个用英文逗号分隔）</label>
      <input type="text" id="conv-tags" value="${escapeHTML((c.tags || []).join(','))}" placeholder="工作,前端,灵感">
    `;
    openModal('编辑分类', bodyHTML, [
      { label: '保存', onClick: () => {
          const record = Object.assign({}, c, {
            folder: $('#conv-folder').value,
            tags: $('#conv-tags').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
          });
          DB.put(DB.STORES.conversations, record).then(() => {
            closeModal();
            refreshAll();
          });
        } },
      { label: '取消', className: 'aia-btn-ghost', onClick: closeModal }
    ]);
  }

  /** 把文本中的 ``` 代码块解析成结构化片段：普通文本 / 代码 */
  function parseViewerContent(text) {
    const src = String(text || '');
    const parts = [];
    const re = /```([\w+#.-]*)\n([\s\S]*?)```/g;
    let last = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) {
        const t = src.slice(last, m.index).trim();
        if (t) parts.push({ type: 'text', value: t });
      }
      parts.push({ type: 'code', lang: m[1] || 'text', value: m[2].replace(/\n$/, '') });
      last = re.lastIndex;
    }
    if (last < src.length) {
      const t = src.slice(last).trim();
      if (t) parts.push({ type: 'text', value: t });
    }
    if (!parts.length && src.trim()) parts.push({ type: 'text', value: src.trim() });
    // 兼容旧数据：连续重复的段落只保留一次（不修改数据库，仅影响展示）
    const seen = new Set();
    parts.forEach((p) => {
      if (p.type !== 'text') return;
      const lines = p.value.split('\n');
      const kept = [];
      let buf = [];
      const flush = () => {
        if (!buf.length) return;
        const block = buf.join('\n').trim();
        const key = block.replace(/\s+/g, ' ');
        if (block && !seen.has(key)) { seen.add(key); kept.push(block); }
        buf = [];
      };
      lines.forEach((line) => {
        if (!line.trim()) { flush(); return; }
        buf.push(line);
      });
      flush();
      p.value = kept.join('\n\n');
    });
    return parts.filter((p) => p.type === 'code' || p.value);
  }

  /** 行内 Markdown：先转义再替换，避免 XSS */
  function renderInline(text) {
    let s = escapeHTML(text);
    // 行内代码（优先，避免内部标记被二次解析）
    s = s.replace(/`([^`]+)`/g, '<code class="aia-md-code">$1</code>');
    // 加粗 / 斜体
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
    // 链接
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return s;
  }

  /** 轻量 Markdown 渲染：标题 / 列表 / 引用 / 段落（代码块由 parseViewerContent 单独处理） */
  function renderMarkdown(text) {
    const lines = String(text || '').split('\n');
    const out = [];
    let inList = false;
    const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };

    lines.forEach((line) => {
      const mHead = line.match(/^(#{1,6})\s+(.*)$/);
      const mUl = line.match(/^\s*[-*+]\s+(.*)$/);
      const mOl = line.match(/^\s*\d+\.\s+(.*)$/);
      const mQuote = line.match(/^\s*>\s?(.*)$/);
      if (mHead) {
        closeList();
        const lv = mHead[1].length;
        out.push('<div class="aia-md-h aia-md-h' + lv + '">' + renderInline(mHead[2]) + '</div>');
      } else if (mUl || mOl) {
        if (!inList) { out.push('<ul class="aia-md-list">'); inList = true; }
        out.push('<li>' + renderInline((mUl || mOl)[1]) + '</li>');
      } else if (mQuote) {
        closeList();
        out.push('<div class="aia-md-quote">' + renderInline(mQuote[1]) + '</div>');
      } else if (!line.trim()) {
        closeList();
      } else {
        closeList();
        out.push('<div class="aia-md-p">' + renderInline(line) + '</div>');
      }
    });
    closeList();
    return out.join('');
  }

  /** 渲染查看弹窗内容：代码块用 pre/code 展示，带复制按钮；其余按 Markdown 渲染 */
  function renderViewerParts(parts) {
    return parts.map((p) => {
      if (p.type === 'code') {
        return `
          <div class="aia-viewer-code-wrap">
            <div class="aia-viewer-code-head">
              <span>${escapeHTML(p.lang)}</span>
              <button class="aia-link aia-viewer-code-copy" data-code="${encodeURIComponent(p.value)}">复制</button>
            </div>
            <pre class="aia-viewer-code"><code>${escapeHTML(p.value)}</code></pre>
          </div>`;
      }
      return `<div class="aia-viewer-text">${renderMarkdown(p.value)}</div>`;
    }).join('');
  }

  /** 查看完整问答内容（代码块单独渲染） */
  function openConversationViewer(id) {
    const c = state.conversations.find((x) => x.id === id);
    if (!c) return;
    const bodyHTML = `
      <div class="aia-viewer">
        <div class="aia-viewer-meta">
          <span class="aia-badge">${escapeHTML(c.siteName || c.siteId || '未知站点')}</span>
          <span>${escapeHTML(fmtTime(c.createdAt))}</span>
        </div>
        <div class="aia-viewer-section">
          <div class="aia-viewer-label">问</div>
          ${renderViewerParts(parseViewerContent(c.question || ''))}
        </div>
        <div class="aia-viewer-section">
          <div class="aia-viewer-label aia-viewer-label-a">答</div>
          ${renderViewerParts(parseViewerContent(c.answer || ''))}
        </div>
      </div>
    `;
    openModal('查看对话', bodyHTML, [
      { label: '复制 Markdown', onClick: () => copyText(buildMarkdown([c], 'qa')).then(() => toast('Markdown 已复制')) },
      { label: '关闭', className: 'aia-btn-ghost', onClick: closeModal }
    ]);

    // 绑定代码块复制按钮
    $$('.aia-viewer-code-copy', $('#modal-body')).forEach((btn) => {
      btn.onclick = () => {
        const code = decodeURIComponent(btn.dataset.code || '');
        copyText(code).then(() => toast('代码已复制'));
      };
    });
  }

  /* ---------------- 标签页切换 ---------------- */

  function switchTab(name) {
    $$('.aia-tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    ['chat', 'template', 'snippet', 'setting'].forEach((n) => {
      $('#panel-' + n).classList.toggle('hidden', n !== name);
    });
    state.tab = name;
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindEvents() {
    $$('.aia-tab').forEach((tab) => (tab.onclick = () => switchTab(tab.dataset.tab)));

    $('#theme-toggle').onclick = () => {
      const isDark = document.documentElement.classList.toggle('dark');
      const next = Object.assign({}, state.settings, { theme: isDark ? 'dark' : 'light' });
      storageSet({ settings: next });
      state.settings = next;
    };

    $('#close-panel').onclick = () => {
      if (IS_IFRAME) window.parent.postMessage({ channel: CHANNEL, token: state.token, direction: 'toPage', action: 'HIDE_PANEL', payload: {} }, '*');
    };

    $('#modal-close').onclick = closeModal;
    $('#modal-mask').addEventListener('click', (e) => {
      if (e.target === $('#modal-mask')) closeModal();
    });

    let searchTimer = null;
    $('#search').addEventListener('input', (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.keyword = e.target.value.trim();
        refreshAll();
      }, 200);
    });

    $('#filter-site').onchange = (e) => { state.siteFilter = e.target.value; refreshAll(); };
    $('#filter-folder').onchange = (e) => { state.folderFilter = e.target.value; refreshAll(); };

    $('#btn-diag').onclick = () => {
      sendToPage('GET_DIAG', {})
        .then((data) => { diag = data; renderDiag(); toast('诊断已刷新'); })
        .catch((err) => toast(err.message));
    };

    $('#btn-fetch').onclick = () => {
      sendToPage('GET_CONVERSATIONS', {})
        .then((list) => {
          if (!list || !list.length) {
            toast('未抓到对话，请点「诊断」查看命中数');
            return;
          }
          return saveConversations(list).then(() => toast('已收藏 ' + list.length + ' 轮对话'));
        })
        .catch((err) => toast(err.message));
    };

    $('#btn-select-all').onclick = () => {
      if (state.selected.size === state.conversations.length) state.selected.clear();
      else state.conversations.forEach((c) => state.selected.add(c.id));
      renderConversations();
    };

    $('#btn-export').onclick = () => {
      const ids = state.selected.size ? state.selected : new Set(state.conversations.map((c) => c.id));
      const items = state.conversations.filter((c) => ids.has(c.id));
      if (!items.length) { toast('没有可导出的对话'); return; }
      const md = buildMarkdown(items, $('#export-mode').value);
      downloadFile('AI-Assistant-对话-' + new Date().toISOString().slice(0, 10) + '.md', md, 'text/markdown;charset=utf-8');
      toast('已导出 ' + items.length + ' 条对话');
    };

    $('#btn-unfav').onclick = () => {
      if (!state.selected.size) { toast('请先勾选对话'); return; }
      const ids = Array.from(state.selected);
      DB.removeMany(DB.STORES.conversations, ids).then(() => {
        state.selected.clear();
        refreshAll();
        toast('已取消收藏 ' + ids.length + ' 条');
      });
    };

    $('#btn-manage-folder').onclick = () => {
      const bodyHTML = `
        <label class="aia-var-label">文件夹列表（多个用英文逗号分隔）</label>
        <input type="text" id="folder-input" value="${escapeHTML(state.folders.join(','))}" placeholder="默认,工作,学习">
      `;
      openModal('管理文件夹', bodyHTML, [
        { label: '保存', onClick: () => {
            state.folders = $('#folder-input').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
            storageSet({ folders: state.folders }).then(() => {
              closeModal();
              updateFolderOptions();
              toast('文件夹已更新');
            });
          } },
        { label: '取消', className: 'aia-btn-ghost', onClick: closeModal }
      ]);
    };

    $('#btn-new-template').onclick = () => openTemplateEditor(null);

    $('#btn-import-template').onclick = () => $('#template-file').click();
    $('#template-file').onchange = (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const list = JSON.parse(reader.result);
          if (!Array.isArray(list)) throw new Error('格式错误');
          const records = list.map((t) => ({
            id: uid('tpl'),
            name: String(t.name || '未命名模板'),
            body: String(t.body || ''),
            createdAt: Date.now()
          }));
          DB.putMany(DB.STORES.templates, records).then(() => {
            refreshAll();
            toast('已导入 ' + records.length + ' 个模板');
          });
        } catch (err) {
          toast('导入失败：JSON 格式不正确');
        }
      };
      reader.readAsText(file);
      e.target.value = '';
    };

    $('#btn-export-template').onclick = () => {
      downloadFile('AI-Assistant-模板-' + new Date().toISOString().slice(0, 10) + '.json',
        JSON.stringify(state.templates.map((t) => ({ name: t.name, body: t.body })), null, 2),
        'application/json;charset=utf-8');
      toast('模板已导出');
    };

    $('#btn-save-settings').onclick = () => persistSettings(collectSettings());
    $('#btn-reset-settings').onclick = () => {
      state.settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
      renderSettings();
      persistSettings(state.settings);
    };
    $('#btn-clear-data').onclick = () => {
      if (!window.confirm('确定清空所有本地收藏、模板与片段吗？此操作不可恢复。')) return;
      Promise.all([
        DB.clear(DB.STORES.conversations),
        DB.clear(DB.STORES.templates),
        DB.clear(DB.STORES.snippets)
      ]).then(() => DB.seedTemplates(BUILTIN_TEMPLATES)).then(() => {
        refreshAll();
        toast('本地数据已清空');
      });
    };
  }

  function updateFolderOptions() {
    const select = $('#filter-folder');
    const current = select.value;
    select.innerHTML = '<option value="">全部文件夹</option>' +
      state.folders.map((f) => `<option value="${escapeHTML(f)}">${escapeHTML(f)}</option>`).join('');
    select.value = current;
  }

  /* ---------------- 初始化 ---------------- */

  function init() {
    if (IS_IFRAME) document.documentElement.classList.add('in-iframe');
    bindEvents();
    storageGet(['settings', 'folders']).then((res) => {
      state.settings = Object.assign({}, DEFAULT_SETTINGS, res.settings || {});
      state.settings.shortcuts = Object.assign({}, DEFAULT_SETTINGS.shortcuts, (res.settings && res.settings.shortcuts) || {});
      state.folders = res.folders || ['默认'];
      if (state.settings.theme === 'dark') document.documentElement.classList.add('dark');
      renderSettings();
      return DB.seedTemplates(BUILTIN_TEMPLATES);
    }).then(refreshAll).then(() => {
      // 初始化完成后，把已收藏 id 推送给页面，收藏按钮显示「已收藏」状态
      syncSavedIds();
    }).catch((err) => toast('初始化失败：' + err.message));

    if (IS_IFRAME) {
      // 通知内容脚本返回站点信息；内容脚本收到后发送 INIT
      window.parent.postMessage({ channel: CHANNEL, direction: 'toPage', action: 'HELLO', payload: {} }, '*');
    } else {
      $('#site-status').textContent = '弹窗模式 · 本地数据';
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

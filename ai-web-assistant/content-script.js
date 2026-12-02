/**
 * content-script.js —— 页面内容脚本（基于真实 DOM 重写）
 * 职责：在目标 AI 页面注入侧边栏、按「扁平消息流」抓取对话、
 *       增强代码块、应用快捷键与页面优化。
 * 约束：不劫持提交，不自动发送提问，不做批量爬虫抓取。
 */
(function () {
  'use strict';

  const CHANNEL = 'AIA_MSG';
  const matcher = window.AIAssistantSiteMatcher;
  const domUtil = window.AIAssistantDOM;

  const site = matcher.matchHostname(location.hostname);
  if (!site) return;

  const TOKEN = 'tok_' + Math.random().toString(36).slice(2) + '_' + Date.now().toString(36);
  const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;
  const READY = !site.pending; // 未完成 DOM 采集的站点不启用抓取

  let options = {
    shortcuts: { newChat: 'Ctrl+Alt+N', clearInput: 'Ctrl+Alt+K', focusSend: 'Ctrl+Alt+Enter' },
    autoFold: true, autoScroll: true, hideRecommend: true, foldThreshold: 1200
  };

  let frame = null;
  let panel = null;
  let panelOpen = false; // 侧边栏是否展开（供页面左移逻辑使用）
  let debounceTimer = null;
  let scrollTimer = null;
  let diag = { messages: 0, pairs: 0, userMsgs: 0, assistantMsgs: 0, codeBlocks: 0, shiftInfo: null };

  const $ = (sel, root) => (root || document).querySelector(sel);
  const find = (sels, root) => domUtil.findFirst(root || document, sels);
  const findAll = (sels, root) => domUtil.findAll(root || document, sels);

  /* ---------------- 工具 ---------------- */

  function textOf(el) {
    if (!el) return '';
    const clone = el.cloneNode(true);
    clone.querySelectorAll('[data-aia-ui]').forEach((n) => n.remove());
    return (clone.innerText || clone.value || clone.textContent || '').trim();
  }
  function cleanText(text) {
    return String(text || '').replace(/\u200b/g, '').replace(/\r\n?/g, '\n')
      .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  /** 文本块去重键：忽略空白差异 */
  function normBlock(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }
  function cleanCode(raw) {
    let s = String(raw || '').replace(/\r\n?/g, '\n');
    s = s.replace(/^\s*```[^\n]*\n?/, '').replace(/\n?```\s*$/, '');
    s = s.split('\n').map((l) => l.replace(/^\s*\d{1,4}\s*[|│:]\s?/, '').replace(/\s+$/, '')).join('\n');
    return s.replace(/\n{3,}/g, '\n\n').trim();
  }
  /** 该节点是否应整棵剔除（注入 UI / 角标 / 思考区 / 脚本样式） */
  function shouldSkipNode(node) {
    if (node.nodeType !== 1) return false;
    if (node.hasAttribute('data-aia-ui')) return true;
    const tag = node.tagName.toLowerCase();
    if (tag === 'sup' || tag === 'script' || tag === 'style' || tag === 'svg') return true;
    // 思考区 / 来源卡片 / 推荐卡片（站点可配置）——判断自身及祖先，剔除更彻底
    const skipSels = (site.answerExclude || []).concat(site.recommend || []);
    return skipSels.some((sel) => {
      try { return !!node.closest(sel); } catch (e) { return false; }
    });
  }

  /** 行内序列化：strong/b → **，em/i → *，code → `，a → [文字](地址) */
  function inlineMarkdown(node) {
    if (node.nodeType === 3) return String(node.nodeValue || '').replace(/\u200b/g, '');
    if (node.nodeType !== 1 || shouldSkipNode(node)) return '';
    const tag = node.tagName.toLowerCase();
    const inner = Array.from(node.childNodes).map(inlineMarkdown).join('');
    if (tag === 'br') return '\n';
    if (tag === 'strong' || tag === 'b') return inner.trim() ? '**' + inner.trim() + '**' : inner;
    if (tag === 'em' || tag === 'i') return inner.trim() ? '*' + inner.trim() + '*' : inner;
    if (tag === 'code') return '`' + inner.replace(/\n/g, ' ') + '`';
    if (tag === 'a') {
      const href = node.getAttribute('href') || '';
      return /^https?:/.test(href) ? '[' + inner.trim() + '](' + href + ')' : inner;
    }
    return inner;
  }

  /** 块级序列化：h1~h6 / p / ul / ol / blockquote / pre，递归子树 */
  function blockMarkdown(node, depth) {
    if (node.nodeType === 3) {
      const t = String(node.nodeValue || '').replace(/\u200b/g, '').trim();
      return t ? t : '';
    }
    if (node.nodeType !== 1 || shouldSkipNode(node)) return '';
    const tag = node.tagName.toLowerCase();

    // 代码块：围栏（沿用清理逻辑）
    if (tag === 'pre') {
      const lang = (node.getAttribute('class') || '').match(/\blang-([\w+#-]+)/);
      const code = cleanCode(node.textContent || '');
      return '```' + (lang ? lang[1] : '') + '\n' + code + '\n```';
    }
    const mHead = tag.match(/^h([1-6])$/);
    if (mHead) {
      const lv = parseInt(mHead[1], 10);
      const t = Array.from(node.childNodes).map(inlineMarkdown).join('').trim();
      return t ? '#'.repeat(lv) + ' ' + t : '';
    }
    if (tag === 'ul' || tag === 'ol') {
      const items = Array.from(node.children)
        .filter((li) => li.tagName.toLowerCase() === 'li')
        .map((li, i) => {
          const prefix = tag === 'ol' ? (i + 1) + '. ' : '- ';
          // li 内的块级子元素（如 p / 嵌套 ul）单独序列化，其余用行内聚合
          const sub = blockMarkdown(li, (depth || 0) + 1).trim();
          const lines = sub.split('\n').filter(Boolean);
          return lines.map((line, j) => (j === 0 ? prefix : '  ') + line).join('\n');
        });
      return items.join('\n');
    }
    if (tag === 'blockquote') {
      const t = Array.from(node.childNodes).map((c) => blockMarkdown(c, (depth || 0) + 1)).join('\n').trim();
      return t ? t.split('\n').map((l) => '> ' + l).join('\n') : '';
    }
    if (tag === 'br') return '';

    // 块级子元素（p / div / h / ul / ol / blockquote / pre / table…）单独成块，
    // 夹在其间的文本与行内元素（strong/em/a/code/span…）聚合成一段，保留行内标记。
    const BLOCK = /^(p|div|h[1-6]|ul|ol|li|blockquote|pre|table|tr|section|article|hr)$/;
    const out = [];
    let inlineBuf = [];
    const flushInline = () => {
      const s = inlineBuf.join('').trim();
      if (s) out.push(s);
      inlineBuf = [];
    };
    Array.from(node.childNodes).forEach((c) => {
      if (c.nodeType === 1 && (BLOCK.test(c.tagName.toLowerCase()) || shouldSkipNode(c))) {
        flushInline();
        const b = blockMarkdown(c, (depth || 0) + 1);
        if (b && b.trim()) out.push(b.trim());
      } else {
        inlineBuf.push(inlineMarkdown(c));
      }
    });
    flushInline();
    return out.join('\n\n');
  }

  /**
   * DOM → Markdown 序列化：把 AI 回答的富文本 DOM 反向还原成带标记的 Markdown，
   * 保留标题 / 列表 / 加粗 / 链接 / 引用 / 代码块结构，供侧边栏 MD 渲染器正确显示。
   */
  function answerTextOf(el) {
    if (!el) return '';
    const clone = el.cloneNode(true);
    clone.querySelectorAll('[data-aia-ui]').forEach((n) => n.remove());

    // 先按站点的 codeBlock 配置把代码块替换成围栏文本节点，
    // 避免嵌套 pre（元宝 .hyc-common-markdown__code 里还有 pre）被重复序列化
    domUtil.findAll(clone, site.codeBlock || []).forEach((block) => {
      const pre = block.tagName === 'PRE' ? block : (block.querySelector('pre') || block);
      const head = block.firstElementChild && block.firstElementChild !== pre ? textOf(block.firstElementChild) : '';
      const m = head.match(/^\s*([a-zA-Z+#-]{1,12})\b/);
      let lang = m && !['复制', '下载', '运行', '保存'].includes(m[1]) ? m[1].toLowerCase() : '';
      // 兜底：语言在 class 里（如 Kimi 的 language-python）
      if (!lang) {
        const cm = (block.getAttribute('class') || '').match(/\blanguage-([\w+#-]+)/);
        if (cm) lang = cm[1].toLowerCase();
      }
      const code = cleanCode(textOf(pre));
      const fence = document.createTextNode('\n\n```' + lang + '\n' + code + '\n```\n\n');
      block.replaceWith(fence);
    });

    return cleanText(blockMarkdown(clone, 0));
  }

  function hash(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    }
    return fallbackCopy(text);
  }
  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e) { /* 忽略 */ }
    ta.remove(); return Promise.resolve();
  }

  function injectStyles() {
    if ($('#aia-style')) return;
    const style = document.createElement('style');
    style.id = 'aia-style';
    style.textContent = `
      .aia-page-btn{display:inline-flex;align-items:center;gap:3px;padding:2px 8px;margin:4px 4px 0 0;
        font-size:11px;line-height:18px;border:1px solid #cbd5e1;border-radius:5px;background:rgba(255,255,255,.94);
        color:#334155;cursor:pointer;z-index:20;}
      .aia-page-btn:hover{border-color:#2563eb;color:#2563eb;}
      /* 收藏按钮：独占一行，落在完整回答下方 */
      .aia-page-btn[data-aia-ui="fav"]{display:block;width:max-content;margin:6px 0 10px;position:relative;z-index:30;}
      .aia-code-tools{position:absolute;top:4px;right:6px;display:flex;gap:6px;z-index:15;}
      .aia-long-folded{max-height:260px;overflow:hidden;position:relative;}
      .aia-long-folded.aia-expanded{max-height:none;overflow:visible;}
      .aia-fold-btn{display:inline-block;margin:4px 0;padding:2px 10px;font-size:11px;
        border:1px solid #cbd5e1;border-radius:5px;background:#f8fafc;color:#2563eb;cursor:pointer;}
      /* 侧边栏展开时压缩页面宽度，把右侧让给侧边栏。
         不用 transform 平移：DeepSeek 等站点的响应式布局基于 body 宽度，
         加宽+平移会导致页面内容被隐藏（白屏）。压缩方案最稳。 */
      html.aia-panel-open body{
        margin-right:var(--aia-shift,460px)!important;
        width:calc(100% - var(--aia-shift,460px))!important;
        transition:margin-right .22s ease,width .22s ease;
      }
      html.aia-panel-open body>*:not(#aia-root){max-width:100%!important;}
      /* 若站点主容器用固定宽度导致内容溢出被遮挡，给出横向滚动兜底 */
      html.aia-panel-open body{overflow-x:auto!important;}
    `;
    document.head.appendChild(style);
  }

  /* ---------------- 注入 UI ---------------- */

  function injectUI() {
    injectStyles();
    const root = document.createElement('div');
    root.id = 'aia-root';
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';

    panel = document.createElement('div');
    panel.id = 'aia-panel';
    panel.style.cssText = 'position:absolute;top:0;right:0;width:460px;max-width:92vw;height:100%;pointer-events:auto;background:#fff;box-shadow:-6px 0 24px rgba(15,23,42,.18);transition:transform .22s ease;transform:translateX(105%);';

    frame = document.createElement('iframe');
    // 加版本号查询参数，强制 iframe 加载最新脚本（改动 UI 时递增版本号）
    frame.src = chrome.runtime.getURL('sidebar/sidebar.html') + '?v=28';
    frame.title = 'AI Assistant 侧边栏';
    frame.style.cssText = 'width:100%;height:100%;border:0;display:block;';
    panel.appendChild(frame);

    const toggle = document.createElement('button');
    toggle.id = 'aia-toggle';
    toggle.textContent = 'AI';
    toggle.title = '展开 / 收起 AI Assistant 侧边栏';
    toggle.style.cssText = 'position:absolute;right:14px;bottom:22px;width:44px;height:44px;border-radius:50%;border:0;background:linear-gradient(135deg,#2563eb,#7c3aed);color:#fff;font-size:13px;font-weight:700;cursor:pointer;pointer-events:auto;box-shadow:0 6px 18px rgba(37,99,235,.4);';

    // 从本地存储恢复展开状态：上次展开则本次也展开
    let open = false;
    function applyState() {
      panelOpen = !!open;
      panel.style.transform = open ? 'translateX(0)' : 'translateX(105%)';
      toggle.style.right = open ? '474px' : '14px';
      // 展开且设置允许时，把 AI 页面整体左移，避免侧边栏遮挡内容
      const shift = open && options.shiftPage !== false;
      document.documentElement.classList.toggle('aia-panel-open', shift);
      document.documentElement.style.setProperty('--aia-shift', (panel.offsetWidth || 460) + 'px');
    }
    chrome.storage.local.get(['sidebarOpen'], (res) => {
      open = res.sidebarOpen === true;
      applyState();
    });
    toggle.onclick = () => {
      open = !open;
      applyState();
      chrome.storage.local.set({ sidebarOpen: open });
    };

    root.appendChild(panel);
    root.appendChild(toggle);
    (document.body || document.documentElement).appendChild(root);

    frame.addEventListener('load', () => {
      postToFrame({ channel: CHANNEL, direction: 'fromPage', action: 'INIT', payload: {
        token: TOKEN, siteId: site.id, siteName: site.name, ready: READY
      } });
      decorateAll();
    });
  }

  function postToFrame(msg) {
    if (frame && frame.contentWindow) {
      frame.contentWindow.postMessage(Object.assign({ token: TOKEN }, msg), EXT_ORIGIN);
    }
  }
  function notifyFrame(action, payload) {
    const msg = { channel: CHANNEL, direction: 'fromPage', action, payload: payload || {} };
    postToFrame(msg); // 页面内 iframe
    // 同时广播给所有扩展页面（工具栏 popup / 其他实例），确保两套 UI 都能收到
    try {
      chrome.runtime.sendMessage(Object.assign({ broadcast: true }, msg), () => {
        void chrome.runtime.lastError; // 无接收方时忽略
      });
    } catch (e) { /* 忽略 */ }
  }

  /* ---------------- 扁平消息流抓取 ---------------- */

  /** 判断消息行角色：标记可在行自身或行内（不同站点两种写法都有） */
  function nodeRole(el) {
    const matchesSelf = (sels) => (sels || []).some((sel) => {
      try { return !!el.matches(sel); } catch (e) { return false; }
    });
    const hasUser = matchesSelf(site.userMark) || !!find(site.userMark, el);
    const hasAssistant = matchesSelf(site.assistantMark) || !!find(site.assistantMark, el);
    if (hasAssistant && !hasUser) return 'assistant';
    if (hasUser && !hasAssistant) return 'user';
    return null;
  }
  function isUserMessage(el) { return nodeRole(el) === 'user'; }
  function isAssistantMessage(el) { return nodeRole(el) === 'assistant'; }

  /** 把一轮问答封装成对话记录 */
  function makeDialogue(question, answer) {
    return {
      id: site.id + '_' + hash(question + '|' + answer),
      siteId: site.id, siteName: site.name,
      title: question.replace(/\s+/g, ' ').slice(0, 60),
      question, answer,
      createdAt: Date.now(), url: location.href
    };
  }

  /**
   * 提取助手正文节点【全部】：一条回答在 DOM 里会被拆成多个块
   * （段落 / 列表 / 小标题 / 总结各有自己的 ds-markdown），
   * 必须全部聚合，只取一个就会丢内容。
   * 同时排除思考区（深度思考模式下思考区也用 ds-markdown 渲染）。
   */
  function answerBodiesOf(el) {
    const all = findAll(site.assistantText, el);
    if (!all.length) return [];
    const excluded = site.answerExclude || [];
    return all.filter((n) => {
      // 排除思考区
      if (excluded.some((sel) => { try { return !!n.closest(sel); } catch (e) { return false; } })) return false;
      // 去掉被其它匹配节点包含的嵌套节点（父子都命中时只保留外层，避免重复）
      return !all.some((other) => other !== n && other.contains(n));
    });
  }

  /** 用户提问同样可能有多个文本块，全部拼接（同样做 DOM→MD 序列化） */
  function questionTextOf(el) {
    return cleanText(findAll(site.userText, el).map((n) => answerTextOf(n)).join('\n\n'));
  }

  /**
   * 唯一的配对入口：扫描消息行 → 判角色 → 顺序配成一问一答。
   * 一条回答被拆成多个助手节点时，合并为同一轮的正文，
   * 收藏按钮挂在「最后一块」下方（回答末尾，位置正确）。
   *
   * 关键约束：正文必须命中「专用选择器」，绝不回退到整行文本，
   * 否则会把助手行里的 message_content 当成用户提问。
   */
  function collectConversations() {
    const messages = findAll(site.message);
    const pairs = [];
    const map = new Map();     // 消息行 -> 对话（用于挂收藏按钮）
    const samples = [];
    let userMsgs = 0, assistantMsgs = 0;
    let cur = null;            // 当前轮：{ q, parts:[], lastEl }
    const seenBlocks = new Set(); // 全文块去重：同一段文本只收一次

    const flush = () => {
      if (!cur || !cur.parts.length) { cur = null; return; }
      const answer = cur.parts.join('\n\n');
      const dialogue = makeDialogue(cur.q, answer);
      pairs.push(dialogue);
      // 按钮挂在最后一块助手节点下方，即完整回答的末尾
      if (cur.lastEl) map.set(cur.lastEl, dialogue);
      cur = null;
    };

    messages.forEach((el, i) => {
      const role = nodeRole(el);
      const q = questionTextOf(el);
      // 聚合该消息行内所有正文块（段落/列表/小标题/总结），而不是只取一个
      const a = answerBodiesOf(el).map((body) => cleanText(answerTextOf(body)))
        .filter((t) => t.length > 2)
        .filter((t) => {
          const key = normBlock(t);
          if (seenBlocks.has(key)) return false;
          seenBlocks.add(key);
          return true;
        }).join('\n\n');
      if (i < 8) samples.push({ role: role || '?', q: q.slice(0, 24), a: a.slice(0, 24) + (a.length > 24 ? '…' : '') });

      if (role === 'user') {
        flush(); // 遇到新提问，结束上一轮
        if (q) { userMsgs++; cur = { q, parts: [], lastEl: null }; }
      } else if (role === 'assistant') {
        if (a && a.length > 2) {
          assistantMsgs++;
          if (cur) { cur.parts.push(a); cur.lastEl = el; }
        }
      }
    });
    flush();

    return { messages, pairs, map, samples, userMsgs, assistantMsgs };
  }

  /** 抓当前页面可见对话，同时刷新诊断数据 */
  function scrapeConversations() {
    const r = collectConversations();
    diag.messages = r.messages.length;
    diag.userMsgs = r.userMsgs;
    diag.assistantMsgs = r.assistantMsgs;
    diag.pairs = r.pairs.length;
    diag.samples = r.samples;
    // 代码块数一并刷新：优先按站点配置，兜底直接数 pre
    const configured = findAll(site.codeBlock || []);
    diag.codeBlocks = configured.length || document.querySelectorAll('pre').length;

    // 页面左移诊断：记录 html 的 class / 变量与 body 布局，排查展开侧栏不生效的站点
    const html = document.documentElement;
    const b = document.body;
    const bs = getComputedStyle(b);
    diag.shiftInfo = {
      open: panelOpen,
      setting: options.shiftPage !== false,
      htmlClass: html.classList.contains('aia-panel-open'),
      shiftVar: html.style.getPropertyValue('--aia-shift') || '',
      bodyPosition: bs.position,
      bodyOverflow: bs.overflow,
      bodyMarginRight: bs.transform,
      bodyWidth: bs.width,
      children: Array.from(b.children).filter((c) => c.id !== 'aia-root').slice(0, 6).map((c) => {
        const cs = getComputedStyle(c);
        return String(c.tagName).toLowerCase() + '.' + String(c.className || '').split(' ')[0]
          + ' [' + cs.position + ' w=' + cs.width + ']';
      })
    };
    notifyFrame('DIAG', diag);
    return r.pairs;
  }

  function scrapeCodeBlocks() {
    const blocks = findAll(site.codeBlock);
    diag.codeBlocks = blocks.length;
    return blocks.map((el) => {
      const pre = el.tagName === 'PRE' ? el : (find(site.codePre, el) || el);
      // 语言标签在代码块头部的首个词（text / html / js）
      let lang = 'text';
      const header = el.firstElementChild ? textOf(el.firstElementChild) : '';
      const m = header.match(/^\s*([a-zA-Z+#-]{1,12})\b/);
      if (m && !['复制', '下载', '运行'].includes(m[1])) lang = m[1].toLowerCase();
      return { language: lang, code: cleanCode(textOf(pre)), createdAt: Date.now() };
    }).filter((x) => x.code);
  }

  /* ---------------- 输入框填充（兼容 React 受控组件） ---------------- */

  function setNativeValue(el, value) {
    // React 通过重写 value 的 setter 追踪变化，必须调用原生 setter 才能触发更新
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, value);
  }

  function insertIntoInput(el, text) {
    if (!el || !text) return false;
    el.focus();
    if (el.isContentEditable) {
      // 富文本（豆包 ProseMirror）：先全选清空，再插入，避免追加到已有内容
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete', false);
      document.execCommand('insertText', false, text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      return true;
    }
    if ('value' in el) {
      setNativeValue(el, text);
      el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, data: text }));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    return false;
  }

  function clearInput() {
    const el = find(site.input);
    if (!el) return false;
    el.focus();
    if (el.isContentEditable) {
      el.innerHTML = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      setNativeValue(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return true;
  }

  /* ---------------- 装饰：收藏按钮 / 代码块按钮 ---------------- */

  // 已收藏的对话 id 集合（由侧边栏同步，用于按钮显示「已收藏」并禁用，防止重复收藏）
  const savedIds = new Set();

  /** 复用唯一配对结果，返回 元素 -> 对话 的映射 */
  function buildMessagePairMap() {
    return collectConversations();
  }

  function decorateMessages() {
    if (!READY) return;
    const { map } = buildMessagePairMap();

    // 清理无效按钮：内部节点残留、或 owner 已不在当前 map 中的按钮
    const owners = new Set();
    map.forEach((d, el) => {
      if (!el.dataset.aiaFavRowId) el.dataset.aiaFavRowId = 'fav_' + Math.random().toString(36).slice(2, 9);
      owners.add(el.dataset.aiaFavRowId);
    });
    document.querySelectorAll('[data-aia-ui="fav"]').forEach((old) => {
      if (!old.getAttribute('data-fav-owner') || !owners.has(old.getAttribute('data-fav-owner'))) old.remove();
    });

    map.forEach((dialogue, el) => {
      const saved = savedIds.has(dialogue.id);
      const owner = el.dataset.aiaFavRowId;
      let btn = document.querySelector('[data-aia-ui="fav"][data-fav-owner="' + owner + '"]');
      if (!btn) {
        btn = document.createElement('button');
        btn.className = 'aia-page-btn';
        btn.setAttribute('data-aia-ui', 'fav');
        btn.setAttribute('data-fav-owner', owner);
        btn.onclick = (e) => {
          e.stopPropagation();
          notifyFrame('SAVE_CONVERSATIONS', [dialogue]);
          btn.textContent = '已收藏';
          btn.disabled = true;
          savedIds.add(dialogue.id);
        };
        // 挂在「最后一个正文块」后面：紧跟回答内容、流式布局，
        // 不能挂在助手行外部（元宝/Kimi 的行容器是宽/特殊布局，按钮会被挤到页面边缘）
        const bodies = answerBodiesOf(el);
        const anchor = bodies[bodies.length - 1] || el;
        anchor.insertAdjacentElement('afterend', btn);
      }
      btn.textContent = saved ? '已收藏' : '★ 收藏';
      btn.disabled = saved;
      btn.title = saved ? '该对话已收藏过，不会重复保存' : '收藏这一轮问答';
    });
  }

  function decorateCodeBlocks() {
    findAll(site.codeBlock).forEach((el) => {
      const pre = el.tagName === 'PRE' ? el : (find(site.codePre, el) || el);
      if (pre.querySelector(':scope > [data-aia-ui="code-tools"]')) return;
      if (getComputedStyle(pre).position === 'static') pre.style.position = 'relative';

      const tools = document.createElement('div');
      tools.className = 'aia-code-tools';
      tools.setAttribute('data-aia-ui', 'code-tools');

      const lang = (() => {
        const header = el.firstElementChild ? textOf(el.firstElementChild) : '';
        const m = header.match(/^\s*([a-zA-Z+#-]{1,12})\b/);
        return m && !['复制', '下载', '运行'].includes(m[1]) ? m[1].toLowerCase() : 'text';
      })();

      const copyBtn = document.createElement('button');
      copyBtn.className = 'aia-page-btn';
      copyBtn.setAttribute('data-aia-ui', 'copy');
      copyBtn.textContent = '纯净复制';
      copyBtn.onclick = (e) => {
        e.stopPropagation();
        copyText(cleanCode(textOf(pre))).then(() => notifyFrame('TOAST', { message: '代码已纯净复制' }));
      };

      const saveBtn = document.createElement('button');
      saveBtn.className = 'aia-page-btn';
      saveBtn.setAttribute('data-aia-ui', 'save');
      saveBtn.textContent = '存片段';
      saveBtn.onclick = (e) => {
        e.stopPropagation();
        notifyFrame('SAVE_SNIPPET', { code: cleanCode(textOf(pre)), language: lang, note: '', siteId: site.id, siteName: site.name });
      };

      tools.appendChild(copyBtn); tools.appendChild(saveBtn);
      pre.appendChild(tools);
    });
  }

  function decorateAll() { decorateMessages(); decorateCodeBlocks(); }

  /* ---------------- 页面优化 ---------------- */

  function foldLongAnswers() {
    if (!READY) return;
    // 一条回答在 DOM 里被拆成多个正文块（段落/列表/小标题各一块），
    // 必须按「整条助手消息的所有块」聚合长度判断，否则每块都 < 阈值，永远不折叠。
    findAll(site.message).filter((el) => isAssistantMessage(el)).forEach((el) => {
      const bodies = answerBodiesOf(el); // 已排除嵌套重复、思考区
      if (!bodies.length) return;
      const length = bodies.reduce((sum, b) => sum + textOf(b).length, 0);
      if (length <= options.foldThreshold) return;

      // 折叠该助手行内的所有正文块（保留行本身，避免破坏页面结构）
      bodies.forEach((body) => {
        if (body.dataset.aiaFolded) return;
        body.dataset.aiaFolded = '1';
        body.classList.add('aia-long-folded');
      });
      // 展开按钮只放一个：用 owner 标记做全局去重（按钮不在 el 直接子元素里，
      // :scope > 检查不到，会导致 MutationObserver 每次触发都重复插入）
      if (!el.dataset.aiaRowId) el.dataset.aiaRowId = 'row_' + Math.random().toString(36).slice(2, 9);
      if (document.querySelector('[data-aia-ui="fold"][data-fold-owner="' + el.dataset.aiaRowId + '"]')) return;
      const btn = document.createElement('button');
      btn.className = 'aia-fold-btn';
      btn.setAttribute('data-aia-ui', 'fold');
      btn.setAttribute('data-fold-owner', el.dataset.aiaRowId);
      btn.textContent = '展开全文（' + length + ' 字）';
      btn.onclick = (e) => {
        e.stopPropagation();
        bodies.forEach((body) => body.classList.toggle('aia-expanded'));
        const expanded = bodies[0].classList.contains('aia-expanded');
        btn.textContent = expanded ? '收起' : '展开全文（' + length + ' 字）';
      };
      bodies[bodies.length - 1].insertAdjacentElement('afterend', btn);
    });
  }

  function applyHideStyle() {
    let style = $('#aia-hide-style');
    if (!style) { style = document.createElement('style'); style.id = 'aia-hide-style'; document.head.appendChild(style); }
    const sels = options.hideRecommend ? site.recommend : [];
    style.textContent = sels.length ? sels.map((s) => s + ' {display:none!important;}').join('\n') : '';
  }

  function getScrollBox() {
    for (const sel of site.scrollBox || []) {
      const el = $(sel);
      if (el && el.scrollHeight > el.clientHeight) return el;
    }
    const cands = Array.from(document.querySelectorAll('body,body *')).filter(
      (el) => el.scrollHeight > el.clientHeight + 60 && el.clientHeight > 200
    );
    return cands.sort((a, b) => b.scrollHeight - a.scrollHeight)[0] || null;
  }

  function maybeScroll() {
    if (!options.autoScroll) return;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      const box = getScrollBox();
      if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 180) box.scrollTop = box.scrollHeight;
    }, 250);
  }

  function applyOptions() {
    applyHideStyle();
    // 重新应用左移状态（设置开关变化时生效）
    document.documentElement.classList.toggle('aia-panel-open', panelOpen && options.shiftPage !== false);
    // 重新应用设置时先清除旧折叠状态，按新阈值重新评估
    document.querySelectorAll('[data-aia-ui="fold"]').forEach((b) => b.remove());
    document.querySelectorAll('.aia-long-folded, .aia-expanded').forEach((b) => {
      b.classList.remove('aia-long-folded', 'aia-expanded');
      delete b.dataset.aiaFolded;
    });
    if (options.autoFold) foldLongAnswers();
    maybeScroll();
  }

  /* ---------------- 快捷键 ---------------- */

  function matchShortcut(e, combo) {
    if (!combo) return false;
    const parts = String(combo).split('+').map((s) => s.trim().toLowerCase());
    const key = parts.pop();
    if (!key) return false;
    return (
      e.ctrlKey === (parts.includes('ctrl') || parts.includes('control')) &&
      e.altKey === parts.includes('alt') &&
      e.shiftKey === parts.includes('shift') &&
      e.metaKey === (parts.includes('meta') || parts.includes('cmd')) &&
      e.key.toLowerCase() === key
    );
  }

  /** 运行时标记按钮：新对话用文本匹配，发送按钮取输入框附近最后一个图标按钮 */
  function markButtons() {
    const newChat = domUtil.findByText(site.newChatText);
    if (newChat && !newChat.hasAttribute('data-aia-role')) newChat.setAttribute('data-aia-role', 'new-chat');

    const input = find(site.input);
    if (input) {
      let container = input.parentElement;
      for (let i = 0; i < 3 && container; i++) {
        const btns = Array.from(container.querySelectorAll('[role="button"],button'));
        const send = btns[btns.length - 1];
        if (send && !send.hasAttribute('data-aia-role')) send.setAttribute('data-aia-role', 'send');
        if (send) break;
        container = container.parentElement;
      }
    }
  }

  function registerShortcuts() {
    document.addEventListener('keydown', (e) => {
      const s = options.shortcuts || {};
      if (matchShortcut(e, s.newChat)) {
        e.preventDefault();
        markButtons();
        const btn = find(site.newChat);
        if (btn) btn.click();
      } else if (matchShortcut(e, s.clearInput)) {
        e.preventDefault();
        clearInput();
      } else if (matchShortcut(e, s.focusSend)) {
        // 仅聚焦原生发送按钮，不点击、不提交
        markButtons();
        const btn = find(site.sendButton);
        if (btn) btn.focus();
      }
    });
  }

  /* ---------------- 消息处理 ---------------- */

  function handleAction(action, payload) {
    switch (action) {
      case 'HELLO':
        postToFrame({ channel: CHANNEL, direction: 'fromPage', action: 'INIT', payload: {
          token: TOKEN, siteId: site.id, siteName: site.name, ready: READY
        } });
        return Promise.resolve(true);
      case 'HIDE_PANEL':
        if (panel) panel.style.transform = 'translateX(105%)';
        panelOpen = false;
        document.documentElement.classList.remove('aia-panel-open');
        { const t = $('#aia-toggle'); if (t) t.style.right = '14px'; }
        return Promise.resolve(true);
      case 'PING':
        return Promise.resolve({ siteId: site.id, siteName: site.name, ready: READY, diag });
      case 'GET_DIAG':
        scrapeConversations();
        return Promise.resolve(diag);
      case 'MARK_SAVED':
        // 侧边栏全量同步已收藏的对话 id（取消收藏后会移除，按钮恢复「★ 收藏」）
        savedIds.clear();
        (payload.ids || []).forEach((id) => savedIds.add(id));
        decorateMessages();
        return Promise.resolve(true);
      case 'GET_CONVERSATIONS':
        return Promise.resolve(scrapeConversations());
      case 'GET_CODE_BLOCKS':
        return Promise.resolve(scrapeCodeBlocks());
      case 'FILL_INPUT':
        return Promise.resolve(insertIntoInput(find(site.input), payload.text || ''));
      case 'CLEAR_INPUT':
        return Promise.resolve(clearInput());
      case 'FOCUS_SEND':
        markButtons();
        { const b = find(site.sendButton); if (b) b.focus(); return Promise.resolve(!!b); }
      case 'NEW_CHAT':
        markButtons();
        { const b = find(site.newChat); if (b) b.click(); return Promise.resolve(!!b); }
      case 'COPY_CODE':
        return copyText(payload.text || '').then(() => true);
      case 'APPLY_OPTIONS':
        options = Object.assign({}, options, payload || {});
        applyOptions();
        return Promise.resolve(true);
      case 'SCROLL_BOTTOM': {
        const box = getScrollBox();
        if (box) box.scrollTop = box.scrollHeight;
        return Promise.resolve(true);
      }
      default:
        return Promise.resolve(null);
    }
  }

  window.addEventListener('message', (event) => {
    if (!frame || event.source !== frame.contentWindow) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'toPage') return;
    if (msg.token !== TOKEN && msg.action !== 'HELLO') return;
    Promise.resolve(handleAction(msg.action, msg.payload || {}))
      .then((data) => postToFrame({ channel: CHANNEL, direction: 'fromPage', id: msg.id, ok: true, data }))
      .catch((err) => postToFrame({ channel: CHANNEL, direction: 'fromPage', id: msg.id, ok: false, error: String((err && err.message) || err) }));
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'toPage') return false;
    Promise.resolve(handleAction(msg.action, msg.payload || {}))
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      options = Object.assign({}, options, changes.settings.newValue || {});
      applyOptions();
    }
  });

  let mutating = false; // 防止本扩展插入按钮触发 observer 形成无限循环

  function startObserving() {
    new MutationObserver(() => {
      if (mutating) return;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        markButtons();
        mutating = true;
        try {
          decorateAll();
          if (options.autoFold) foldLongAnswers();
        } finally {
          setTimeout(() => { mutating = false; }, 500);
        }
        maybeScroll();
      }, 400);
    }).observe(document.body || document.documentElement, { childList: true, subtree: true });
  }

  function start() {
    chrome.storage.local.get(['settings'], (res) => {
      if (res && res.settings) options = Object.assign({}, options, res.settings);
      injectUI();
      registerShortcuts();
      markButtons();
      applyOptions();
      startObserving();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();

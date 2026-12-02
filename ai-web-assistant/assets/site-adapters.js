/**
 * assets/site-adapters.js —— 站点适配规则（基于真实 DOM 采集）
 * 职责：集中管理各 AI 站点的域名匹配与 DOM 锚点。
 *
 * 模型说明（重要）：
 * 真实 AI 站点是「扁平消息流」—— 用户消息与助手消息交替出现，
 * 不存在「一个容器包住一问一答」的结构。因此适配配置用「消息节点 + 角色标记」，
 * 由 content-script.js 抓所有消息节点后按角色配对成对话。
 *
 * 新增站点：只需在 ADAPTERS 追加一项，并在 manifest.json 补域名匹配。
 */
(function () {
  'use strict';

  const ADAPTERS = [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      hostnames: ['chat.deepseek.com', 'www.deepseek.com'],

      // 扁平消息节点：所有用户/助手消息都是这个 class
      message: ['[class*="ds-message"]'],

      // 角色判定：在消息节点内部查找标记（存在即判定为该角色）
      userMark: ['[class*="ds-collapsible-text"]'],
      assistantMark: ['[class*="ds-markdown"], [class*="ds-think-content"]'],

      // 正文提取：用户取 collapsible-text，助手取 ds-markdown（不含思考过程）
      userText: ['[class*="ds-collapsible-text"]'],
      assistantText: ['[class*="ds-markdown"]'],
      // 深度思考开启后，思考区内部也有 ds-markdown，必须排除，否则会抓到分析片段
      answerExclude: ['[class*="ds-think-content"]'],

      // 输入框：原生 textarea
      input: ['textarea'],

      // 发送按钮：输入框所在容器内的图标按钮（用 data-aia-role 在运行时标记）
      sendButton: ['[data-aia-role="send"]', 'textarea ~ [role="button"]'],

      // 新对话：左侧栏有明确文本「开启新对话」，运行时用文本匹配标记
      newChat: ['[data-aia-role="new-chat"]'],

      // 代码块：容器是 .md-code-block，pre 在里面
      codeBlock: ['.md-code-block'],
      codePre: ['pre'],
      codeLang: ['[class*="md-code-block"] [class*="lang"]', '[class*="md-code-block"]'],

      // 推荐模块（DeepSeek 底部「继续提问」等）
      recommend: ['[class*="ds-recommend"]', '[class*="suggest-question"]'],

      // 自动滚动容器
      scrollBox: ['.ds-virtual-list', '[class*="ds-scroll-area"]'],

      // 新对话按钮的可见文本（用于文本匹配兜底）
      newChatText: ['开启新对话', '新对话']
    },

    // 以下三个站点尚未采集真实 DOM，保留结构占位，避免误抓。
    // 采集方法见「使用与适配说明.md」。未适配时不注入抓取逻辑。
    {
      id: 'doubao',
      name: '豆包',
      hostnames: ['www.doubao.com', 'doubao.com'],

      // 豆包真实结构：union_message = 单条消息行（扁平排列），
      // 用户行内含 send_message，助手行内含 receive_message
      message: ['[data-testid="union_message"]'],
      // 角色标记（在消息行「内部」查找）
      userMark: ['[data-testid="send_message"]'],
      assistantMark: ['[data-testid="receive_message"]'],
      // 正文：用户行必须带 send_message 前缀（否则会误命中助手行的 message_content），
      // 助手正文用 message_text_content（只在助手行存在）
      userText: ['[data-testid="send_message"] [data-testid="message_content"]'],
      assistantText: ['[data-testid="message_text_content"]'],

      // 输入框是 ProseMirror 富文本
      input: ['.tiptap.ProseMirror', '[contenteditable="true"]'],
      sendButton: ['[data-testid="chat_input"] [role="button"]'],
      newChat: ['[data-testid="create_conversation_button"]'],
      newChatText: ['新对话'],

      codeBlock: ['pre'], codePre: ['pre'], codeLang: [],
      recommend: ['[data-testid="suggest_message_list"]'],
      scrollBox: ['[data-testid="message-list"]', '.scroller'],
      pending: false
    },
    {
      id: 'kimi',
      name: 'Kimi',
      hostnames: ['kimi.moonshot.cn', 'www.kimi.com', 'kimi.com'],

      // Kimi 真实结构（2026-12 采集）：
      // 滚动容器 .chat-detail-main > .chat-content-container > .chat-content-list
      // 消息行 .chat-content-item（用户行后缀 -user，助手行后缀 -assistant）
      message: ['.chat-content-item'],
      userMark: ['.chat-content-item-user', '.segment-user'],
      assistantMark: ['.chat-content-item-assistant', '.segment-assistant'],
      // 用户正文在 .user-content__text，助手正文在 .markdown（含多段/列表/代码块）
      userText: ['.user-content__text'],
      assistantText: ['.markdown'],
      // 只排除「思考已完成」这个头部（正文的兄弟节点），
      // 不能排除 .toolcall-rollup（它是正文 .markdown 的祖先）
      answerExclude: ['.toolcall-title-container', '.toolcall-flow__summary', '[aria="收起工具调用"]'],

      input: ['.chat-input-editor[role="textbox"]', 'textarea', '[contenteditable="true"]'],
      sendButton: ['[data-aia-role="send"]', 'button.speech-button ~ button', '.chat-editor-wrap button'],
      newChat: ['[data-aia-role="new-chat"]'],
      newChatText: ['新建会话', '新对话'],

      codeBlock: ['pre[class*="language-"]', '.syntax-highlighter'],
      codePre: ['pre'], codeLang: ['pre[class*="language-"]'],
      recommend: [], scrollBox: ['.chat-detail-main'],
      pending: false
    },
    {
      id: 'qwen',
      name: '通义千问',
      hostnames: ['tongyi.aliyun.com', 'qwen.ai', 'www.qwen.ai', 'chat.qwen.ai'],
      message: [], userMark: [], assistantMark: [], userText: [], assistantText: [],
      input: ['textarea', '[contenteditable="true"]'],
      sendButton: [], newChat: [], codeBlock: ['pre'],
      codePre: ['pre'], codeLang: [], recommend: [], scrollBox: [],
      newChatText: ['新对话'], pending: true
    },
    // 以下站点已加入域名白名单，等待真实 DOM 采集后启用抓取
    {
      id: 'yuanbao',
      name: '腾讯元宝',
      hostnames: ['yuanbao.tencent.com'],

      // 元宝真实结构（2026-12 采集）：
      // 滚动容器 .agent-chat__list__content-wrapper > .agent-chat__list__content
      // 消息行 .agent-chat__list__item，用户行 --human / 助手行 --ai，
      // 行内还有 data-conv-speaker="human" 稳定属性
      message: ['.agent-chat__list__item'],
      userMark: ['.agent-chat__bubble--human', '[data-conv-speaker="human"]'],
      assistantMark: ['.agent-chat__bubble--ai', '[data-conv-speaker="ai"]'],
      // 用户正文在 .agent-chat__bubble--human 内；助手正文在最内层 .hyc-common-markdown
      userText: ['.agent-chat__bubble--human [class*="bubble__content"]', '.agent-chat__bubble--human'],
      assistantText: ['.hyc-common-markdown'],
      // 工具栏按钮在正文外，无需排除；勾选框不在正文内
      answerExclude: [],

      // Quill 富文本编辑器 .ql-editor（contenteditable）
      input: ['.ql-editor[contenteditable="true"]', 'textarea'],
      sendButton: ['[data-aia-role="send"]', '.ql-editor ~ [role="button"]'],
      newChat: ['[data-aia-role="new-chat"]', '.yb-common-nav__trigger[aria-label="新建对话"]'],
      newChatText: ['新建对话'],

      codeBlock: ['.hyc-common-markdown__code', '.ybc-pre-component'],
      codePre: ['pre'], codeLang: ['[class*="language-"], .hyc-common-markdown__code-lan'],
      recommend: [], scrollBox: ['.agent-chat__list__content-wrapper'],
      pending: false
    },
    {
      id: 'lingma',
      name: '通义灵码',
      hostnames: ['lingma.aliyun.com'],
      message: [], userMark: [], assistantMark: [], userText: [], assistantText: [],
      input: ['textarea', '[contenteditable="true"]'],
      sendButton: [], newChat: [], codeBlock: ['pre'],
      codePre: ['pre'], codeLang: [], recommend: [], scrollBox: [],
      newChatText: ['新对话'], pending: true
    }
  ];

  function matchHostname(hostname) {
    const host = String(hostname || '').toLowerCase();
    return ADAPTERS.find((a) => a.hostnames.indexOf(host) !== -1) || null;
  }

  /** 按顺序返回第一个命中的元素 */
  function findFirst(root, selectors) {
    for (const sel of selectors || []) {
      try {
        const el = (root || document).querySelector(sel);
        if (el) return el;
      } catch (e) { /* 选择器不支持则跳过 */ }
    }
    return null;
  }

  /** 按顺序返回第一批命中的元素 */
  function findAll(root, selectors) {
    for (const sel of selectors || []) {
      try {
        const list = Array.from((root || document).querySelectorAll(sel));
        if (list.length) return list;
      } catch (e) { /* 选择器不支持则跳过 */ }
    }
    return [];
  }

  /** 用可见文本查找元素（用于无 aria-label 的图标按钮） */
  function findByText(texts, root) {
    const targets = texts || [];
    if (!targets.length) return null;
    const all = Array.from((root || document).querySelectorAll('div,span,button,a,[role="button"]'));
    // 第一轮：精确匹配
    for (const el of all) {
      const t = (el.innerText || '').trim();
      if (targets.indexOf(t) !== -1) return el;
    }
    // 第二轮：包含匹配（按钮带图标/换行时精确匹配失败），取最内层元素
    for (const el of all) {
      const t = (el.innerText || '').trim();
      if (!t || t.length > 80) continue;
      if (targets.some((target) => t.indexOf(target) !== -1)) {
        const child = Array.from(el.children).find((c) => {
          const ct = (c.innerText || '').trim();
          return targets.some((target) => ct === target || ct.indexOf(target) !== -1);
        });
        return child || el;
      }
    }
    return null;
  }

  window.AIAssistantAdapters = ADAPTERS;
  window.AIAssistantSiteMatcher = { matchHostname };
  window.AIAssistantDOM = { findFirst, findAll, findByText };
})();

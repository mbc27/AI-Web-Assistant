/* eslint-disable no-console */
/**
 * 站点 DOM 采集脚本 v3 —— 纯文本输出，避免 console.table 折叠导致复制不全。
 * 在目标平台 Console 整段粘贴运行，然后把「=== 开始 ===」到「=== 结束 ===」之间全部贴回。
 * 前提：已登录、有一轮完整问答（最好含代码块）。
 */
(() => {
  const out = [];
  const log = (s) => out.push(s);
  const clean = (s, n = 60) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const desc = (el) => {
    if (!el) return 'null';
    const cls = clean(el.className, 70);
    const tid = el.getAttribute('data-testid');
    const aria = el.getAttribute('aria-label');
    const role = el.getAttribute('role');
    return el.tagName.toLowerCase()
      + (cls ? '.' + cls : '')
      + (tid ? ' [testid=' + tid + ']' : '')
      + (aria ? ' [aria=' + aria + ']' : '')
      + (role ? ' [role=' + role + ']' : '');
  };
  const txt = (el, n = 55) => clean(el && el.innerText, n);

  log('=== 开始 ===');
  log('HOST: ' + location.hostname);

  /* 1. 找真正的滚动容器（消息列表） */
  const scrollers = [...document.querySelectorAll('body,body *')]
    .filter(el => el.scrollHeight > el.clientHeight + 80 && el.clientHeight > 200)
    .sort((a, b) => b.scrollHeight - a.scrollHeight);
  const scroller = scrollers[0];
  log('\n[滚动容器候选 top5]');
  scrollers.slice(0, 5).forEach((el, i) => log('  ' + i + ': ' + desc(el) + ' clientH=' + el.clientHeight + ' scrollH=' + el.scrollHeight));

  /* 2. 滚动容器的直接子元素 = 消息行候选（这是最关键的部分） */
  if (scroller) {
    const rows = Array.from(scroller.children);
    log('\n[消息行候选] 滚动容器直接子元素共 ' + rows.length + ' 个');
    rows.slice(0, 14).forEach((row, i) => {
      log('ROW[' + i + ']: ' + desc(row) + ' len=' + (row.innerText || '').trim().length + ' text="' + txt(row, 80) + '"');
      Array.from(row.children).slice(0, 6).forEach((c, j) => {
        log('    L1[' + j + ']: ' + desc(c) + ' text="' + txt(c, 55) + '"');
        Array.from(c.children).slice(0, 5).forEach((d, k) => {
          log('        L2[' + k + ']: ' + desc(d) + ' text="' + txt(d, 45) + '"');
        });
      });
    });
  }

  /* 3. 滚动容器内所有带稳定属性的元素（data-testid / aria-label / role） */
  const root = scroller || document;
  const attrs = [...root.querySelectorAll('[data-testid],[aria-label],[role]')]
    .filter(el => !el.closest('[class*="sidebar"], [class*="side-bar"], nav'))
    .map(el => desc(el) + ' text="' + txt(el, 35) + '"');
  log('\n[稳定属性元素 top40] 共 ' + attrs.length + ' 个');
  attrs.slice(0, 40).forEach((s, i) => log('  ' + i + ': ' + s));

  /* 4. 富文本正文节点：含 strong/ul/pre/h1-h3 的元素（助手正文特征） */
  const bodies = [...root.querySelectorAll('div,section')]
    .filter(el => el.querySelector('strong,b,em,i,ul,ol,blockquote,pre,code,h1,h2,h3'))
    .filter(el => (el.innerText || '').trim().length > 20)
    .slice(0, 12)
    .map(el => desc(el) + ' len=' + (el.innerText || '').trim().length + ' text="' + txt(el, 55) + '"');
  log('\n[富文本正文节点 top12]');
  bodies.forEach((s, i) => log('  ' + i + ': ' + s));

  /* 5. 输入框 */
  const inputs = [...document.querySelectorAll('textarea,[contenteditable="true"],[role="textbox"],.tiptap,.ProseMirror')]
    .map(el => desc(el) + ' placeholder="' + (el.getAttribute('placeholder') || '') + '"');
  log('\n[输入框]');
  inputs.forEach((s, i) => log('  ' + i + ': ' + s));

  /* 6. 按钮：发送 / 新建对话 / 其它 icon */
  const btns = [...document.querySelectorAll('button,[role="button"]')]
    .filter(el => el.getAttribute('aria-label') || el.getAttribute('title') || clean(el.innerText, 30))
    .slice(0, 45)
    .map(el => desc(el) + ' text="' + txt(el, 30) + '" title="' + (el.getAttribute('title') || '') + '"');
  log('\n[按钮 top45]');
  btns.forEach((s, i) => log('  ' + i + ': ' + s));

  /* 7. 代码块 */
  const pres = [...document.querySelectorAll('pre')].slice(0, 6)
    .map(el => desc(el) + ' parent=' + desc(el.parentElement) + ' code="' + txt(el, 35) + '"');
  log('\n[代码块 top6]');
  pres.forEach((s, i) => log('  ' + i + ': ' + s));

  /* 8. 一条用户消息和一条助手消息的 outerHTML 片段（确认层级） */
  if (scroller) {
    log('\n[前 2 个消息行的 outerHTML 片段]');
    Array.from(scroller.children).slice(0, 2).forEach((row, i) => {
      log('ROW[' + i + ']: ' + row.outerHTML.slice(0, 1000));
    });
  }

  log('\n=== 结束 ===');
  console.log(out.join('\n'));
  return out.join('\n');
})();

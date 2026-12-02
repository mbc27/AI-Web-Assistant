/**
 * assets/db.js —— IndexedDB 本地数据库操作层
 * 职责：对话、模板、代码片段的增删改查与本地全文检索。
 * 说明：仅在扩展页面（侧边栏）上下文使用；内容脚本运行于网页环境，不能直接访问该库。
 *       所有数据保存在浏览器本地，不会上传。
 */
(function () {
  'use strict';

  const DB_NAME = 'AIAssistantDB';
  const DB_VERSION = 1;
  const STORE_CONVERSATIONS = 'conversations';
  const STORE_TEMPLATES = 'templates';
  const STORE_SNIPPETS = 'snippets';

  let dbPromise = null;

  /** 打开（或创建）数据库，并按需建立索引 */
  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_CONVERSATIONS)) {
          const s = db.createObjectStore(STORE_CONVERSATIONS, { keyPath: 'id' });
          s.createIndex('createdAt', 'createdAt');
          s.createIndex('siteId', 'siteId');
          s.createIndex('folder', 'folder');
        }
        if (!db.objectStoreNames.contains(STORE_TEMPLATES)) {
          const s = db.createObjectStore(STORE_TEMPLATES, { keyPath: 'id' });
          s.createIndex('createdAt', 'createdAt');
        }
        if (!db.objectStoreNames.contains(STORE_SNIPPETS)) {
          const s = db.createObjectStore(STORE_SNIPPETS, { keyPath: 'id' });
          s.createIndex('createdAt', 'createdAt');
          s.createIndex('language', 'language');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  /** 通用事务执行器 */
  function run(storeName, mode, handler) {
    return openDB().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, mode);
          const store = tx.objectStore(storeName);
          let result;
          try {
            result = handler(store);
          } catch (e) {
            reject(e);
            return;
          }
          tx.oncomplete = () => resolve(result && result.result !== undefined ? result.result : result);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        })
    );
  }

  /**
   * 数据版本号：任何写操作后递增。
   * 所有侧边栏实例（页面内 iframe / 工具栏 popup / 其他标签页）监听
   * chrome.storage.onChanged 的 dataVersion 变化，即可实时刷新列表，
   * 无需手动刷新当前 AI 平台页面。
   */
  function bumpVersion() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get('dataVersion', (res) => {
          chrome.storage.local.set({ dataVersion: (res.dataVersion || 0) + 1 }, resolve);
        });
      } catch (e) {
        resolve(); // 非扩展上下文时忽略
      }
    });
  }

  /** 写操作完成后广播数据变更 */
  function withVersion(promise) {
    return Promise.resolve(promise).then((res) => bumpVersion().then(() => res));
  }

  function getAll(storeName) {
    return run(storeName, 'readonly', (s) => s.getAll());
  }

  function put(storeName, record) {
    return withVersion(run(storeName, 'readwrite', (s) => s.put(record)));
  }

  function putMany(storeName, records) {
    return withVersion(run(storeName, 'readwrite', (s) => {
      records.forEach((r) => s.put(r));
      return records.length;
    }));
  }

  function remove(storeName, id) {
    return withVersion(run(storeName, 'readwrite', (s) => s.delete(id)));
  }

  function removeMany(storeName, ids) {
    return withVersion(run(storeName, 'readwrite', (s) => {
      ids.forEach((id) => s.delete(id));
      return ids.length;
    }));
  }

  function clear(storeName) {
    return withVersion(run(storeName, 'readwrite', (s) => s.clear()));
  }

  /** 轻量模糊匹配：分词包含 + 逐字符包含，覆盖标题与正文 */
  function fuzzyMatch(text, query) {
    if (!query || !query.trim()) return true;
    const t = String(text || '').toLowerCase();
    const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    return tokens.every((tok) => {
      if (t.includes(tok)) return true;
      if (tok.length < 2) return false;
      return tok.split('').every((ch) => t.includes(ch));
    });
  }

  /** 本地全文检索：标题 + 正文，可叠加站点 / 文件夹 / 标签过滤 */
  function queryConversations(options) {
    const o = options || {};
    return getAll(STORE_CONVERSATIONS).then((list) => {
      return list
        .filter((c) => {
          if (o.siteId && c.siteId !== o.siteId) return false;
          if (o.folder && c.folder !== o.folder) return false;
          if (o.tag && (c.tags || []).indexOf(o.tag) === -1) return false;
          const haystack = [c.title, c.question, c.answer, (c.tags || []).join(' ')].join('\n');
          return fuzzyMatch(haystack, o.keyword || '');
        })
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    });
  }

  /** 首次使用时写入内置模板 */
  function seedTemplates(builtins) {
    return getAll(STORE_TEMPLATES).then((list) => {
      if (list.length) return list;
      return putMany(STORE_TEMPLATES, builtins).then(() => builtins);
    });
  }

  window.AIAssistantDB = {
    open: openDB,
    getAll,
    put,
    putMany,
    remove,
    removeMany,
    clear,
    fuzzyMatch,
    queryConversations,
    seedTemplates,
    STORES: {
      conversations: STORE_CONVERSATIONS,
      templates: STORE_TEMPLATES,
      snippets: STORE_SNIPPETS
    }
  };
})();

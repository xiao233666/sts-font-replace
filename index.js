import { extension_settings } from '../../../extensions.js';
import { eventSource, event_types, saveSettingsDebounced } from '../../../../script.js';

const BASE_URL = new URL('.', import.meta.url);
const SETTINGS_KEY = 'sts-font-replace';
const DB_NAME = 'sts-font-replace';
const DB_VERSION = 1;
const STORE_NAME = 'fonts';
const STYLE_ID = 'sts-font-replace-style';
const FONT_EXT_RE = /\.(ttf|otf|woff2?)$/i;
// 跟 Acsus-Paws-Puffs 一样：所有元素都换字体，只排除 Font Awesome 图标
const TARGET_SELECTOR =
    '*:not([class*="fa-"]):not(.fa):not(.fas):not(.far):not(.fab):not(.fal):not(.fad)';

const settings = extension_settings[SETTINGS_KEY] || (extension_settings[SETTINGS_KEY] = {});
if (typeof settings.enabled !== 'boolean') settings.enabled = true;
if (typeof settings.currentId !== 'string') settings.currentId = null;

const loadedFaces = new Map(); // id -> { family, face }

/* ---------- 小工具 ---------- */

function toast(message, type = 'info') {
    try {
        if (globalThis.toastr) {
            globalThis.toastr[type](message, '字体替换');
            return;
        }
    } catch {
        // ignore
    }
    console.log('[sts-font-replace]', message);
}

function familyFor(id) {
    return 'StsFont-' + String(id).replace(/[^a-zA-Z0-9_-]/g, '');
}

/* ---------- IndexedDB ---------- */

let dbPromise = null;

function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        if (!globalThis.indexedDB) {
            reject(new Error('浏览器不支持 IndexedDB'));
            return;
        }
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME, { keyPath: 'id' });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('打开数据库失败'));
    });
    return dbPromise;
}

async function dbCall(mode, action) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, mode);
        const store = tx.objectStore(STORE_NAME);
        let request;
        try {
            request = action(store);
        } catch (error) {
            reject(error);
            return;
        }
        tx.oncomplete = () => resolve(request ? request.result : undefined);
        tx.onerror = () => reject(tx.error || new Error('数据库事务失败'));
        tx.onabort = () => reject(tx.error || new Error('数据库事务中止'));
        if (request) {
            request.onerror = () => reject(request.error || new Error('数据库请求失败'));
        }
    });
}

const listFonts = () => dbCall('readonly', (store) => store.getAll());
const getFont = (id) => dbCall('readonly', (store) => store.get(id));
const putFont = (rec) => dbCall('readwrite', (store) => store.put(rec));
const deleteFont = (id) => dbCall('readwrite', (store) => store.delete(id));

/* ---------- 字体加载与应用 ---------- */

async function ensureFace(rec) {
    if (loadedFaces.has(rec.id)) return loadedFaces.get(rec.id);

    const family = familyFor(rec.id);
    const buffer = await rec.blob.arrayBuffer();
    const face = new FontFace(family, buffer);
    await face.load();
    document.fonts.add(face);

    const entry = { family, face };
    loadedFaces.set(rec.id, entry);
    return entry;
}

function clearApplied() {
    const el = document.getElementById(STYLE_ID);
    if (el) el.remove();
}

async function applyCurrent() {
    clearApplied();

    if (!settings.enabled || !settings.currentId) return;

    const rec = await getFont(settings.currentId);
    if (!rec) {
        settings.currentId = null;
        saveSettingsDebounced();
        return;
    }

    let entry;
    try {
        entry = await ensureFace(rec);
    } catch (error) {
        console.error('[sts-font-replace] 字体加载失败', error);
        toast(`字体「${rec.name}」加载失败`, 'error');
        return;
    }

    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `${TARGET_SELECTOR} { font-family: '${entry.family}', sans-serif !important; }`;
    document.head.appendChild(style);
}

/* ---------- 界面 ---------- */

let listEl = null;

async function renderList() {
    if (!listEl) return;
    let records = [];
    try {
        records = await listFonts();
    } catch (error) {
        console.error('[sts-font-replace] 读取字体列表失败', error);
        return;
    }
    records.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
    listEl.innerHTML = '';

    if (!records.length) {
        const empty = document.createElement('div');
        empty.className = 'sts-fr-empty';
        empty.textContent = '还没有上传字体';
        listEl.appendChild(empty);
        return;
    }

    for (const rec of records) {
        const row = document.createElement('div');
        row.className = 'sts-fr-row' + (rec.id === settings.currentId ? ' active' : '');

        const name = document.createElement('div');
        name.className = 'sts-fr-name';
        name.textContent = rec.name;
        name.title = rec.fileName || rec.name;

        const badge = document.createElement('div');
        badge.className = 'sts-fr-badge';
        badge.textContent = rec.id === settings.currentId ? '使用中' : '';

        const del = document.createElement('button');
        del.className = 'menu_button sts-fr-del';
        del.title = '删除';
        del.innerHTML = '<i class="fa-solid fa-trash-can"></i>';

        del.addEventListener('click', async (e) => {
            e.stopPropagation();
            await removeFont(rec.id);
        });
        row.addEventListener('click', () => setCurrent(rec.id));

        row.append(name, badge, del);
        listEl.appendChild(row);
    }
}

async function setCurrent(id) {
    settings.currentId = id;
    saveSettingsDebounced();
    await applyCurrent();
    await renderList();
}

async function removeFont(id) {
    try {
        await deleteFont(id);
    } catch (error) {
        console.error('[sts-font-replace] 删除字体失败', error);
        return;
    }

    const entry = loadedFaces.get(id);
    if (entry) {
        try {
            document.fonts.delete(entry.face);
        } catch {
            // ignore
        }
        loadedFaces.delete(id);
    }

    if (settings.currentId === id) {
        settings.currentId = null;
        saveSettingsDebounced();
        clearApplied();
    }

    await renderList();
}

async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    let firstAddedId = null;

    for (const file of files) {
        if (!FONT_EXT_RE.test(file.name)) {
            toast(`不支持的格式：${file.name}`, 'warning');
            continue;
        }
        const rec = {
            id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
            name: file.name.replace(FONT_EXT_RE, ''),
            fileName: file.name,
            size: file.size,
            addedAt: Date.now(),
            blob: file,
        };
        try {
            await putFont(rec);
            if (!firstAddedId) firstAddedId = rec.id;
        } catch (error) {
            console.error('[sts-font-replace] 保存字体失败', error);
            toast(`保存「${file.name}」失败`, 'error');
        }
    }

    if (firstAddedId && !settings.currentId) {
        settings.currentId = firstAddedId;
        saveSettingsDebounced();
        await applyCurrent();
    }

    await renderList();
}

/* ---------- 样式注入（防止宿主不加载 manifest 里的 css） ---------- */

async function injectStyles() {
    const STYLE_TAG_ID = 'sts-font-replace-ext-style';
    if (document.getElementById(STYLE_TAG_ID)) return;
    try {
        const css = await (await fetch(new URL('style.css', BASE_URL))).text();
        const style = document.createElement('style');
        style.id = STYLE_TAG_ID;
        style.textContent = css;
        document.head.appendChild(style);
    } catch (error) {
        console.warn('[sts-font-replace] 注入样式失败', error);
    }
}

function pinUploadButton(btn) {
    const rules = {
        'writing-mode': 'horizontal-tb',
        'text-orientation': 'mixed',
        'white-space': 'nowrap',
        'word-break': 'keep-all',
        'overflow-wrap': 'normal',
        'width': 'auto',
        'min-width': 'max-content',
        'max-width': 'none',
        'height': 'auto',
        'display': 'inline-flex',
        'flex-direction': 'row',
        'flex-wrap': 'nowrap',
        'align-items': 'center',
        'justify-content': 'center',
        'flex': '0 0 auto',
    };
    for (const [prop, value] of Object.entries(rules)) {
        btn.style.setProperty(prop, value, 'important');
    }
}

/* ---------- 初始化 ---------- */

function findContainer() {
    return document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
}

async function init() {
    if (document.getElementById('sts_fr_list')) return;

    let container = findContainer();
    if (!container) {
        // 面板容器还没渲染出来时，等酒馆 APP_READY 再试一次
        await new Promise((resolve) => {
            if (eventSource && event_types?.APP_READY) {
                const handler = () => {
                    eventSource.removeListener(event_types.APP_READY, handler);
                    resolve();
                };
                eventSource.once(event_types.APP_READY, handler);
            } else {
                setTimeout(resolve, 1000);
            }
        });
        container = findContainer();
    }
    if (!container) {
        console.warn('[sts-font-replace] 找不到设置面板容器');
        return;
    }

    const html = await (await fetch(new URL('settings.html', BASE_URL))).text();
    const wrap = document.createElement('div');
    wrap.innerHTML = html;
    container.appendChild(wrap.firstElementChild);

    listEl = document.getElementById('sts_fr_list');
    const enabledEl = document.getElementById('sts_fr_enabled');
    const fileInput = document.getElementById('sts_fr_file');
    const uploadBtn = document.getElementById('sts_fr_upload_btn');

    if (!listEl || !enabledEl || !fileInput || !uploadBtn) {
        console.warn('[sts-font-replace] 设置面板元素没找到，跳过初始化');
        return;
    }

    await injectStyles();
    pinUploadButton(uploadBtn);

    enabledEl.checked = !!settings.enabled;
    enabledEl.addEventListener('change', async () => {
        settings.enabled = enabledEl.checked;
        saveSettingsDebounced();
        await applyCurrent();
        await renderList();
    });

    uploadBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
        await handleFiles(fileInput.files);
        fileInput.value = '';
    });

    await applyCurrent();
    await renderList();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => init().catch((e) => console.error(e)));
} else {
    init().catch((e) => console.error(e));
}

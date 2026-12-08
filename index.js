(() => {
    'use strict';

    const EXT_NAME = 'theme_script_binder';
    const STORAGE_VERSION = 6;
    const DEFAULT_FOLDER_NAME = '📦 默认分组';

    const DEFAULT_SETTINGS = {
        version: STORAGE_VERSION,
        enabled: true,
        exclusiveScripts: true,
        autoSwitchOnChar: true,
        lockBgOnChat: false,
        showToast: true,
        showInTavernHelper: true,
        packUngroupedToDefault: true,
        linkSmartGroups: true,
        minGroupSize: 2,
        bindingSort: 'current_first',
        groupSort: 'original',
        activeBindingId: '',
        bindings: [],
        folderMeta: {},
        scriptMeta: {},
        pinnedScriptIds: [],
        scriptTimestamps: {},
    };

    const FOLDER_COLORS = [
        '#7c9eff', '#e685b5', '#75b798', '#f0b849',
        '#a370f7', '#fd7e14', '#6edff6', '#ea868f',
    ];

    const zhCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

    let lastKnownTheme = '';
    let isApplying = false;
    let cachedBackgrounds = [];
    let bgFetchPromise = null;
    let runtimeCache = { trees: {} };
    let searchDebounceTimer = null;
    let thInjectTimer = null;

    let modalState = {
        isOpen: false,
        activeTab: 'bindings',
        editingBindingId: null,
        bindingSearch: '',
        groupTarget: 'global',
        groupSearch: '',
        groupFilter: 'all',
        expandedFolders: new Set(),
        selectedScriptIds: new Set(),
        batchMode: false,
    };

    // ==================== 基础工具 & 浅色/深色主题自动识别 ====================

    function getCtx() {
        return window.SillyTavern?.getContext?.() || null;
    }

    function getSettings() {
        const ctx = getCtx();
        if (!ctx) return { ...DEFAULT_SETTINGS };
        if (!ctx.extensionSettings[EXT_NAME]) {
            ctx.extensionSettings[EXT_NAME] = structuredClone(DEFAULT_SETTINGS);
        }
        const s = ctx.extensionSettings[EXT_NAME];
        for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
            if (s[k] === undefined) s[k] = structuredClone(v);
        }
        if (!Array.isArray(s.bindings)) s.bindings = [];
        for (const b of s.bindings) {
            if (!b.scriptMode) b.scriptMode = 'all'; // 'all' | 'single'
            if (b.preferredScriptId === undefined) b.preferredScriptId = '';
        }
        if (!Array.isArray(s.pinnedScriptIds)) s.pinnedScriptIds = [];
        if (!s.folderMeta || typeof s.folderMeta !== 'object') s.folderMeta = {};
        if (!s.scriptMeta || typeof s.scriptMeta !== 'object') s.scriptMeta = {};
        if (!s.scriptTimestamps || typeof s.scriptTimestamps !== 'object') s.scriptTimestamps = {};
        return s;
    }

    function saveSettings() {
        const ctx = getCtx();
        if (ctx?.saveSettingsDebounced) ctx.saveSettingsDebounced();
    }

    function uuid() {
        if (crypto?.randomUUID) return crypto.randomUUID();
        return 'tsb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }

    function escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function normalizeUrl(raw) {
        const u = String(raw || '').trim();
        if (!u) return '';
        if (/^https?:\/\//i.test(u)) return u;
        return 'https://' + u;
    }

    function getBindingDisplayName(b) {
        if (!b) return '未命名方案';
        return (b.name && b.name.trim()) ? b.name.trim() : (b.theme || '未命名方案');
    }

    function detectThemeMode() {
        try {
            const probe = document.createElement('span');
            probe.style.color = 'var(--SmartThemeBodyColor)';
            probe.style.display = 'none';
            document.body.appendChild(probe);
            const rgbStr = getComputedStyle(probe).color || getComputedStyle(document.body).color || '';
            probe.remove();

            const m = rgbStr.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
            if (m) {
                const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
                const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
                return lum < 0.52 ? 'light' : 'dark';
            }
        } catch { /* ignore */ }
        return 'dark';
    }

    function syncThemeModeToElements() {
        const mode = detectThemeMode();
        $('#tsb-modal-overlay, .tsb-submodal-overlay, .tsb-th-inject-bar, #tsb_settings_root').attr('data-tsb-mode', mode);
    }

    function notify(msg, type = 'info') {
        const s = getSettings();
        if (!s.showToast && type === 'info') return;
        if (window.toastr && typeof window.toastr[type] === 'function') {
            window.toastr[type](msg, '主题脚本管家');
        } else {
            console.log(`[ThemeScriptBinder][${type}] ${msg}`);
        }
    }

    function openSourceLink(url) {
        const clean = normalizeUrl(url);
        if (!clean) return;
        const action = confirm(`原帖链接：\n${clean}\n\n「确定」打开链接 / 「取消」复制链接`);
        if (action) {
            window.open(clean, '_blank', 'noopener,noreferrer');
        } else if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(clean)
                .then(() => notify('已复制链接', 'success'))
                .catch(() => prompt('请复制链接：', clean));
        } else {
            prompt('请复制链接：', clean);
        }
    }

    function getItemSourceUrl(id) {
        if (!id) return '';
        const s = getSettings();
        return s.scriptMeta[id]?.sourceUrl || s.folderMeta[id]?.sourceUrl || '';
    }

    function setItemSourceUrl(id, url, isFolder = false) {
        if (!id) return;
        const s = getSettings();
        const store = isFolder ? s.folderMeta : s.scriptMeta;
        const trimmed = String(url || '').trim();
        if (trimmed) {
            store[id] = { ...(store[id] || {}), sourceUrl: trimmed };
        } else if (store[id]) {
            delete store[id].sourceUrl;
            if (Object.keys(store[id]).length === 0) delete store[id];
        }
    }

    // ==================== 嘎嘎资源分组 (SmartGroups) 联动读取器 ====================

    function extractThemeGroupsFromScope(scopeObj, validThemeSet) {
        if (!scopeObj || typeof scopeObj !== 'object') return null;

        const groupMap = new Map();
        const addItem = (gName, tName) => {
            const g = String(gName || '').trim();
            const t = String(tName || '').trim();
            if (!g || !t || !validThemeSet.has(t)) return;
            if (!groupMap.has(g)) groupMap.set(g, new Set());
            groupMap.get(g).add(t);
        };

        const idToName = new Map();
        const rawGroups = Array.isArray(scopeObj.groups)
            ? scopeObj.groups
            : (Array.isArray(scopeObj.folders) ? scopeObj.folders : null);

        if (rawGroups) {
            for (const g of rawGroups) {
                if (!g || typeof g !== 'object') continue;
                const gName = g.name || g.title || g.label || g.id;
                if (g.id && gName) idToName.set(String(g.id), String(gName));
                const list = g.items || g.entries || g.members || g.presets || g.themes;
                if (Array.isArray(list)) {
                    for (const t of list) addItem(gName, typeof t === 'string' ? t : (t?.name || t?.value));
                }
            }
        } else if (scopeObj.groups && typeof scopeObj.groups === 'object') {
            for (const [k, v] of Object.entries(scopeObj.groups)) {
                if (Array.isArray(v)) {
                    for (const t of v) addItem(k, typeof t === 'string' ? t : (t?.name || t?.value));
                } else if (v && typeof v === 'object') {
                    const gName = v.name || v.title || k;
                    idToName.set(String(k), String(gName));
                    const list = v.items || v.entries || v.members;
                    if (Array.isArray(list)) {
                        for (const t of list) addItem(gName, typeof t === 'string' ? t : (t?.name || t?.value));
                    }
                }
            }
        }

        const mapKeys = ['assignments', 'itemToGroup', 'itemGroups', 'manual', 'auto', 'manualAssignments', 'autoAssignments', 'map'];
        for (const mk of mapKeys) {
            const m = scopeObj[mk];
            if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
            for (const [tName, gRef] of Object.entries(m)) {
                if (!gRef) continue;
                const gId = typeof gRef === 'object' ? (gRef.groupId || gRef.group || gRef.name || gRef.id) : String(gRef);
                if (!gId) continue;
                const resolvedName = idToName.get(String(gId)) || String(gId);
                addItem(resolvedName, tName);
            }
        }

        if (groupMap.size === 0) return null;

        const assigned = new Set();
        const groups = [];
        for (const [name, set] of groupMap.entries()) {
            const items = Array.from(set);
            if (items.length > 0) {
                groups.push({ name, items });
                for (const t of items) assigned.add(t);
            }
        }
        return groups.length > 0 ? { groups, assigned } : null;
    }

    function readSmartGroupsForThemes(allThemes) {
        const s = getSettings();
        if (!s.linkSmartGroups || !Array.isArray(allThemes) || allThemes.length === 0) {
            return { detected: false, groups: [], ungrouped: allThemes };
        }

        const validThemeSet = new Set(allThemes);
        const ctx = getCtx();
        const extSettings = ctx?.extensionSettings || {};

        const candidateRoots = [];
        for (const [key, val] of Object.entries(extSettings)) {
            if (!val || typeof val !== 'object' || key === EXT_NAME) continue;
            if (/smart.?group|gaga|preset.?group/i.test(key)) candidateRoots.unshift(val);
            else if (val.themes || val.resources?.themes || val.scopes?.themes || val.byScope?.themes) candidateRoots.push(val);
        }

        try {
            const rawLs = localStorage.getItem('preset-group-manager:state');
            if (rawLs) {
                const parsed = JSON.parse(rawLs);
                if (parsed && typeof parsed === 'object') candidateRoots.push(parsed);
            }
        } catch { /* ignore */ }

        const themeScopeKeys = ['themes', '#themes', 'theme', 'ui_theme', 'uiTheme', 'ui-theme', 'ui_themes'];

        for (const root of candidateRoots) {
            const containers = [
                root, root.resources, root.scopes, root.byScope, root.categories, root.data, root.state,
            ].filter(x => x && typeof x === 'object');

            for (const box of containers) {
                for (const tk of themeScopeKeys) {
                    if (box[tk] && typeof box[tk] === 'object') {
                        const res = extractThemeGroupsFromScope(box[tk], validThemeSet);
                        if (res) {
                            const ungrouped = allThemes.filter(t => !res.assigned.has(t));
                            return { detected: true, groups: res.groups, ungrouped };
                        }
                    }
                }
            }
        }

        return { detected: false, groups: [], ungrouped: allThemes };
    }

    function buildThemePickerHtml({
        allThemes,
        selectedSet,
        inputType = 'radio',
        inputName = 'tsb-ed-theme-radio',
        inputClass = 'tsb-ed-theme-radio',
        searchQuery = '',
        expandedGroupSet = new Set(),
        themeBindingCounts = new Map(),
        currentTheme = '',
    }) {
        const sg = readSmartGroupsForThemes(allThemes);
        const q = searchQuery.trim().toLowerCase();

        const renderRow = (t) => {
            const isSel = selectedSet.has(t);
            const curBadge = t === currentTheme ? '<span class="tsb-badge tsb-badge-accent">当前</span>' : '';
            const cnt = themeBindingCounts.get(t) || 0;
            const ruleBadge = cnt > 0
                ? `<span class="tsb-badge tsb-badge-muted">${cnt} 方案</span>`
                : '';
            return `
                <label class="tsb-check-item ${isSel ? 'is-selected' : ''}">
                    <input type="${inputType}" ${inputType === 'radio' ? `name="${inputName}"` : ''} class="${inputClass}" value="${escapeHtml(t)}" ${isSel ? 'checked' : ''}>
                    <span style="flex:1; min-width:0; word-break:break-word;">${escapeHtml(t)}</span>
                    ${curBadge}
                    ${ruleBadge}
                </label>
            `;
        };

        if (!sg.detected) {
            const list = allThemes.filter(t => !q || t.toLowerCase().includes(q));
            if (list.length === 0) {
                return { detected: false, groupCount: 0, html: `<div class="tsb-hint" style="padding:12px;text-align:center;">无匹配主题</div>` };
            }
            return { detected: false, groupCount: 0, html: list.map(renderRow).join('') };
        }

        let html = '';
        let totalMatched = 0;

        const allGroups = sg.groups.slice();
        if (sg.ungrouped.length > 0) {
            allGroups.push({ name: '未分组主题', items: sg.ungrouped, isUngrouped: true });
        }

        for (const g of allGroups) {
            const groupNameMatch = q && g.name.toLowerCase().includes(q);
            const matchedItems = g.items.filter(t => !q || groupNameMatch || t.toLowerCase().includes(q));
            if (q && matchedItems.length === 0) continue;

            totalMatched += matchedItems.length;
            const hasSelectedInside = matchedItems.some(t => selectedSet.has(t));
            const isExpanded = Boolean(q) || expandedGroupSet.has(g.name) || (expandedGroupSet.size === 0 && hasSelectedInside);
            const selectedCount = matchedItems.filter(t => selectedSet.has(t)).length;

            html += `
                <div class="tsb-sg-group ${isExpanded ? '' : 'is-collapsed'}" data-sg-name="${escapeHtml(g.name)}">
                    <div class="tsb-sg-head">
                        <span style="display:inline-flex;align-items:center;gap:7px;min-width:0;flex:1;">
                            <i class="fa-solid ${isExpanded ? 'fa-chevron-down' : 'fa-chevron-right'}" style="font-size:10px;opacity:0.65;flex-shrink:0;"></i>
                            <i class="fa-solid ${g.isUngrouped ? 'fa-inbox' : 'fa-folder'}" style="color:var(--tsb-accent);flex-shrink:0;"></i>
                            <span class="tsb-sg-title">${escapeHtml(g.name)}</span>
                        </span>
                        <span class="tsb-inline-row" style="gap:4px;flex-shrink:0;">
                            ${selectedCount > 0 ? `<span class="tsb-badge tsb-badge-accent">已选 ${selectedCount}</span>` : ''}
                            <span class="tsb-badge tsb-badge-muted">${matchedItems.length}</span>
                        </span>
                    </div>
                    <div class="tsb-sg-body">
                        ${matchedItems.map(renderRow).join('')}
                    </div>
                </div>
            `;
        }

        if (totalMatched === 0) {
            html = `<div class="tsb-hint" style="padding:12px;text-align:center;">无匹配主题或分组</div>`;
        }

        return { detected: true, groupCount: sg.groups.length, html };
    }

    // ==================== 酒馆助手 (TavernHelper) API 封装 ====================

    function isTavernHelperReady() {
        return Boolean(
            window.TavernHelper &&
            typeof window.TavernHelper.getScriptTrees === 'function' &&
            typeof window.TavernHelper.replaceScriptTrees === 'function'
        );
    }

    function invalidateTreesCache(type = null) {
        if (type) delete runtimeCache.trees[type];
        else runtimeCache.trees = {};
    }

    function syncScriptTimestamps(trees) {
        if (!Array.isArray(trees) || trees.length === 0) return;
        const s = getSettings();
        const tsMap = s.scriptTimestamps;
        const hasAny = Object.keys(tsMap).length > 0;
        const now = Date.now();
        let dirty = false;
        let seq = 0;

        const stamp = (id) => {
            if (!id) return;
            if (tsMap[id] === undefined) {
                tsMap[id] = hasAny ? (now + seq) : (now - 1000000 + seq);
                seq++;
                dirty = true;
            }
        };

        for (const item of trees) {
            if (!item) continue;
            stamp(item.id);
            if (item.type === 'folder' && Array.isArray(item.scripts)) {
                for (const sub of item.scripts) stamp(sub?.id);
            }
        }
        if (dirty) saveSettings();
    }

    function getScriptTreesSafe(type = 'global', useCache = false) {
        if (useCache && Array.isArray(runtimeCache.trees[type])) {
            return runtimeCache.trees[type];
        }
        if (!isTavernHelperReady()) return [];
        try {
            const trees = window.TavernHelper.getScriptTrees({ type });
            const arr = Array.isArray(trees) ? trees : [];
            runtimeCache.trees[type] = arr;
            syncScriptTimestamps(arr);
            return arr;
        } catch (err) {
            console.warn(`[ThemeScriptBinder] getScriptTrees(${type}) failed:`, err);
            return [];
        }
    }

    function replaceScriptTreesSafe(trees, type = 'global') {
        if (!isTavernHelperReady()) {
            notify('未检测到酒馆助手 (JS-Slash-Runner)', 'warning');
            return false;
        }
        try {
            window.TavernHelper.replaceScriptTrees(trees, { type });
            invalidateTreesCache(type);
            return true;
        } catch (err) {
            console.error(`[ThemeScriptBinder] replaceScriptTrees(${type}) failed:`, err);
            notify('保存脚本失败', 'error');
            return false;
        }
    }

    function indexScriptTrees(trees) {
        const map = new Map();
        for (const item of trees) {
            if (!item || !item.id) continue;
            if (item.type === 'folder') {
                map.set(item.id, { kind: 'folder', item, parent: null });
                for (const sub of (item.scripts || [])) {
                    if (sub && sub.id) map.set(sub.id, { kind: 'script', item: sub, parent: item });
                }
            } else {
                map.set(item.id, { kind: 'script', item, parent: null });
            }
        }
        return map;
    }

    function buildScriptToBindingsMap(bindings) {
        const map = new Map();
        for (const b of bindings) {
            if (!b || !Array.isArray(b.scriptIds)) continue;
            const info = { id: b.id, label: getBindingDisplayName(b), theme: b.theme };
            for (const id of b.scriptIds) {
                let arr = map.get(id);
                if (!arr) { arr = []; map.set(id, arr); }
                if (!arr.some(x => x.id === b.id)) arr.push(info);
            }
        }
        return map;
    }

    function getThemeBindingCounts(bindings) {
        const m = new Map();
        for (const b of bindings) {
            if (!b?.theme) continue;
            m.set(b.theme, (m.get(b.theme) || 0) + 1);
        }
        return m;
    }

    function getCurrentlyEnabledGlobalScriptIds() {
        const trees = getScriptTreesSafe('global', false);
        const ids = [];
        for (const item of trees) {
            if (item.type === 'folder') {
                if (!item.enabled) continue;
                for (const sub of (item.scripts || [])) {
                    if (sub.enabled) ids.push(sub.id);
                }
            } else if (item.enabled) {
                ids.push(item.id);
            }
        }
        return ids;
    }

    // ==================== 默认分组收纳 ====================

    function packUngroupedIntoDefaultFolder(targetType = 'global', { silent = false } = {}) {
        if (!isTavernHelperReady()) return false;
        const trees = getScriptTreesSafe(targetType, false);
        const looseScripts = trees.filter(x => x && x.type !== 'folder');
        if (looseScripts.length === 0) {
            if (!silent) notify('没有散落的未分组脚本', 'info');
            return false;
        }

        const folders = trees.filter(x => x && x.type === 'folder');
        let defaultFolder = folders.find(f => f.name === DEFAULT_FOLDER_NAME);
        if (!defaultFolder) {
            defaultFolder = {
                type: 'folder',
                enabled: true,
                name: DEFAULT_FOLDER_NAME,
                id: uuid(),
                icon: 'fa-solid fa-box-archive',
                color: '#9aa0a6',
                scripts: [],
            };
            folders.push(defaultFolder);
        }

        defaultFolder.scripts = [...(defaultFolder.scripts || []), ...looseScripts];
        const ok = replaceScriptTreesSafe(folders, targetType);
        if (ok && !silent) {
            notify(`已收进「${DEFAULT_FOLDER_NAME}」(${looseScripts.length} 个)`, 'success');
        }
        return ok;
    }

    // ==================== 排序引擎 ====================

    function getItemTimestamp(item, tsMap) {
        if (!item) return 0;
        if (item.type === 'folder' && Array.isArray(item.scripts) && item.scripts.length > 0) {
            let maxT = tsMap[item.id] || 0;
            for (const sub of item.scripts) {
                const t = tsMap[sub.id] || 0;
                if (t > maxT) maxT = t;
            }
            return maxT;
        }
        return tsMap[item.id] || 0;
    }

    function sortScriptItems(arr, sortMode, { scriptToBindings = null, parentId = null } = {}) {
        if (!sortMode || sortMode === 'original') return arr;
        const s = getSettings();
        const tsMap = s.scriptTimestamps || {};
        const copy = arr.slice();

        const hasBound = (item) => {
            if (!scriptToBindings) return false;
            if ((scriptToBindings.get(item.id) || []).length > 0) return true;
            if (parentId && (scriptToBindings.get(parentId) || []).length > 0) return true;
            if (item.type === 'folder' && Array.isArray(item.scripts)) {
                return item.scripts.some(sub => (scriptToBindings.get(sub.id) || []).length > 0);
            }
            return false;
        };

        const keepDefaultLast = (a, b, cmp) => {
            const aDef = a.type === 'folder' && a.name === DEFAULT_FOLDER_NAME ? 1 : 0;
            const bDef = b.type === 'folder' && b.name === DEFAULT_FOLDER_NAME ? 1 : 0;
            if (aDef !== bDef) return aDef - bDef;
            return cmp;
        };

        if (sortMode === 'name_asc') {
            copy.sort((a, b) => keepDefaultLast(a, b, zhCollator.compare(a.name || '', b.name || '')));
        } else if (sortMode === 'name_desc') {
            copy.sort((a, b) => keepDefaultLast(a, b, zhCollator.compare(b.name || '', a.name || '')));
        } else if (sortMode === 'time_desc') {
            copy.sort((a, b) => keepDefaultLast(a, b, getItemTimestamp(b, tsMap) - getItemTimestamp(a, tsMap)));
        } else if (sortMode === 'time_asc') {
            copy.sort((a, b) => keepDefaultLast(a, b, getItemTimestamp(a, tsMap) - getItemTimestamp(b, tsMap)));
        } else if (sortMode === 'enabled_first') {
            copy.sort((a, b) => {
                const diff = (b.enabled ? 1 : 0) - (a.enabled ? 1 : 0);
                return keepDefaultLast(a, b, diff !== 0 ? diff : zhCollator.compare(a.name || '', b.name || ''));
            });
        } else if (sortMode === 'bound_first') {
            copy.sort((a, b) => {
                const diff = (hasBound(b) ? 1 : 0) - (hasBound(a) ? 1 : 0);
                return keepDefaultLast(a, b, diff !== 0 ? diff : zhCollator.compare(a.name || '', b.name || ''));
            });
        }
        return copy;
    }

    function applySortToNativeTrees(targetType, sortMode) {
        if (!sortMode || sortMode === 'original') return false;
        const settings = getSettings();
        const trees = getScriptTreesSafe(targetType, false);
        if (trees.length === 0) return false;

        const scriptToBindings = targetType === 'global' ? buildScriptToBindingsMap(settings.bindings) : null;
        const folders = trees.filter(x => x.type === 'folder');
        const rootScripts = trees.filter(x => x.type !== 'folder');

        const sortedFolders = sortScriptItems(folders, sortMode, { scriptToBindings });
        for (const f of sortedFolders) {
            if (Array.isArray(f.scripts) && f.scripts.length > 1) {
                f.scripts = sortScriptItems(f.scripts, sortMode, { scriptToBindings, parentId: f.id });
            }
        }
        const sortedRoots = sortScriptItems(rootScripts, sortMode, { scriptToBindings });

        return replaceScriptTreesSafe([...sortedFolders, ...sortedRoots], targetType);
    }

    // ==================== 智能自动分组引擎 ====================

    function isScriptPinned(scriptId) {
        return getSettings().pinnedScriptIds.includes(scriptId);
    }

    function setScriptsPinned(scriptIds, pinned = true) {
        const s = getSettings();
        const set = new Set(s.pinnedScriptIds);
        for (const id of scriptIds) {
            if (pinned) set.add(id);
            else set.delete(id);
        }
        s.pinnedScriptIds = Array.from(set);
        saveSettings();
    }

    function stripVersionAndVariant(name) {
        let s = String(name || '').trim();
        s = s.replace(/[\s\-_]*[(\[【（](?:v?\d[\d.\-_a-z]*|beta|alpha|rc\d*|test|fix|mod|测试版?|正式版?|修复版?|改版?|[ab]版)[)\]】）]\s*$/gi, '');
        s = s.replace(/[\s\-_]+(?:v\.?\d+(?:\.\d+)*(?:[a-z]\d*)?|\d+\.\d+(?:\.\d+)?|beta\d*|alpha\d*|rc\d*|test|测试版?|正式版?|修复版?|[ab]版)\s*$/gi, '');
        return s.trim();
    }

    function extractExplicitGroupKey(name) {
        const raw = String(name || '').trim();
        if (!raw) return null;

        const bracketMatch = raw.match(/^[【\[（(《]([^】\]）)》]{1,16})[】\]）)》]\s*.+/);
        if (bracketMatch) {
            const tag = bracketMatch[1].trim();
            if (tag && !/^v?\d+(\.\d+)*$/i.test(tag)) return tag;
        }

        const sepMatch = raw.match(/^([^\s\-_|｜/：:]{2,14})(?:\s*[-_|｜/：:]\s*|\s+-\s+).+/);
        if (sepMatch) {
            const prefix = sepMatch[1].trim();
            if (prefix && !/^v?\d+(\.\d+)*$/i.test(prefix)) return prefix;
        }
        return null;
    }

    function smartAutoGroupScripts(targetType = 'global') {
        const settings = getSettings();
        const minSize = Math.max(2, Number(settings.minGroupSize) || 2);
        const pinnedSet = new Set(settings.pinnedScriptIds || []);
        const trees = getScriptTreesSafe(targetType, false);

        const candidates = [];
        const existingFoldersByName = new Map();
        const keptTrees = [];

        for (const item of trees) {
            if (item.type === 'folder') {
                const pinnedSubs = [];
                for (const sub of (item.scripts || [])) {
                    if (pinnedSet.has(sub.id)) pinnedSubs.push(sub);
                    else candidates.push({ script: sub, origFolderId: item.id });
                }
                item.scripts = pinnedSubs;
                existingFoldersByName.set(item.name, item);
                keptTrees.push(item);
            } else {
                if (pinnedSet.has(item.id)) keptTrees.push(item);
                else candidates.push({ script: item, origFolderId: null });
            }
        }

        if (candidates.length === 0) {
            notify('所有脚本均已固定，无需整理', 'info');
            return false;
        }

        const bucketMap = new Map();
        const addToBucket = (key, cand) => {
            if (!bucketMap.has(key)) bucketMap.set(key, []);
            bucketMap.get(key).push(cand);
        };

        const leftover = [];
        for (const cand of candidates) {
            const name = cand.script.name || '';
            const explicit = extractExplicitGroupKey(name);
            if (explicit) {
                addToBucket(explicit, cand);
            } else {
                const base = stripVersionAndVariant(name);
                if (base && base !== name && base.length >= 2) addToBucket(base, cand);
                else leftover.push(cand);
            }
        }

        const prefixCounts = new Map();
        const candPrefixMap = new Map();
        for (const cand of leftover) {
            const clean = stripVersionAndVariant(cand.script.name || '').replace(/^[【\[（(《]+/, '');
            const tokenMatch = clean.match(/^([\u4e00-\u9fa5]{2,4}|[a-zA-Z]{3,12})/);
            if (tokenMatch) {
                const p = tokenMatch[1];
                candPrefixMap.set(cand, p);
                prefixCounts.set(p, (prefixCounts.get(p) || 0) + 1);
            }
        }

        const finalUngrouped = [];
        for (const cand of leftover) {
            const p = candPrefixMap.get(cand);
            if (p && prefixCounts.get(p) >= minSize) addToBucket(p, cand);
            else finalUngrouped.push(cand);
        }

        let groupedCount = 0;
        let folderIndex = keptTrees.filter(x => x.type === 'folder').length;

        for (const [groupName, items] of bucketMap.entries()) {
            const existingFolder = existingFoldersByName.get(groupName);
            if (!existingFolder && items.length < minSize) {
                finalUngrouped.push(...items);
                continue;
            }
            let targetFolder = existingFolder;
            if (!targetFolder) {
                targetFolder = {
                    type: 'folder',
                    enabled: true,
                    name: groupName,
                    id: uuid(),
                    icon: 'fa-solid fa-folder',
                    color: FOLDER_COLORS[folderIndex % FOLDER_COLORS.length],
                    scripts: [],
                };
                folderIndex++;
                keptTrees.unshift(targetFolder);
                existingFoldersByName.set(groupName, targetFolder);
            }
            for (const c of items) {
                targetFolder.scripts.push(c.script);
                groupedCount++;
            }
        }

        if (settings.packUngroupedToDefault && finalUngrouped.length > 0) {
            let defFolder = existingFoldersByName.get(DEFAULT_FOLDER_NAME);
            if (!defFolder) {
                defFolder = {
                    type: 'folder',
                    enabled: true,
                    name: DEFAULT_FOLDER_NAME,
                    id: uuid(),
                    icon: 'fa-solid fa-box-archive',
                    color: '#9aa0a6',
                    scripts: [],
                };
                keptTrees.push(defFolder);
            }
            for (const c of finalUngrouped) defFolder.scripts.push(c.script);
        }

        const cleanedTrees = keptTrees.filter(item => item.type !== 'folder' || (item.scripts || []).length > 0);
        if (!settings.packUngroupedToDefault) {
            for (const c of finalUngrouped) cleanedTrees.push(c.script);
        }

        if (replaceScriptTreesSafe(cleanedTrees, targetType)) {
            const defNote = (settings.packUngroupedToDefault && finalUngrouped.length > 0)
                ? `，其余 ${finalUngrouped.length} 个收进默认分组` : '';
            notify(`智能整理完成：归组 ${groupedCount} 个${defNote}`, 'success');
            return true;
        }
        return false;
    }

    // ==================== 酒馆主题 / 背景 / 角色 读取与应用 ====================

    function getAllThemes() {
        const list = [];
        const seen = new Set();
        $('#themes option').each(function () {
            const val = String($(this).val() ?? '').trim();
            if (val && !seen.has(val)) { seen.add(val); list.push(val); }
        });
        return list;
    }

    function getCurrentTheme() {
        const val = $('#themes').val();
        if (val) return String(val);
        return getCtx()?.powerUserSettings?.theme || '';
    }

    function getAllCharacters() {
        const chars = getCtx()?.characters || [];
        return chars
            .filter(c => c && c.avatar)
            .map(c => ({ avatar: c.avatar, name: c.name || c.avatar }))
            .sort((a, b) => zhCollator.compare(a.name, b.name));
    }

    function getCurrentCharacterAvatar() {
        const ctx = getCtx();
        if (!ctx || ctx.characterId === undefined || ctx.characterId === null) return '';
        return ctx.characters?.[ctx.characterId]?.avatar || '';
    }

    function getBgThumbUrl(bgFile) {
        if (!bgFile) return '';
        const ctx = getCtx();
        if (typeof ctx?.getThumbnailUrl === 'function') return ctx.getThumbnailUrl('bg', bgFile);
        return `thumbnail?type=bg&file=${encodeURIComponent(bgFile)}`;
    }

    function getBgFullUrl(bgFile) {
        return bgFile ? `backgrounds/${encodeURIComponent(bgFile)}` : '';
    }

    function fetchAllBackgroundsLazy() {
        if (cachedBackgrounds.length > 0) return Promise.resolve(cachedBackgrounds);
        if (bgFetchPromise) return bgFetchPromise;

        bgFetchPromise = (async () => {
            const fromDom = new Set();
            $('#bg_menu_content .bg_example, #bg_custom_content .bg_example').each(function () {
                const f = $(this).attr('bgfile');
                if (f) fromDom.add(f);
            });

            try {
                const ctx = getCtx();
                const headers = ctx?.getRequestHeaders ? ctx.getRequestHeaders() : { 'Content-Type': 'application/json' };
                const res = await fetch('/api/backgrounds/all', {
                    method: 'POST', headers, body: JSON.stringify({}),
                });
                if (res.ok) {
                    const data = await res.json();
                    const images = Array.isArray(data?.images) ? data.images : (Array.isArray(data) ? data : []);
                    for (const img of images) {
                        if (typeof img === 'string') fromDom.add(img);
                        else if (img?.path) fromDom.add(img.path);
                        else if (img?.name) fromDom.add(img.name);
                    }
                }
            } catch (err) {
                console.warn('[ThemeScriptBinder] fetch backgrounds failed:', err);
            }

            cachedBackgrounds = Array.from(fromDom).sort((a, b) => zhCollator.compare(a, b));
            bgFetchPromise = null;
            return cachedBackgrounds;
        })();

        return bgFetchPromise;
    }

    function getCurrentBackground() {
        const selected = $('#bg_menu_content .bg_example.bg_selected, #bg_custom_content .bg_example.bg_selected').first().attr('bgfile');
        if (selected) return selected;
        const bgImg = $('#bg1').css('background-image') || '';
        const match = bgImg.match(/backgrounds\/([^"')]+)/i);
        if (match) {
            try { return decodeURIComponent(match[1]); } catch { return match[1]; }
        }
        return '';
    }

    function applyBackground(bgFile) {
        if (!bgFile) return;
        const settings = getSettings();
        const ctx = getCtx();

        if (settings.lockBgOnChat && ctx?.eventSource && ctx?.eventTypes?.FORCE_SET_BACKGROUND) {
            const encoded = encodeURIComponent(bgFile);
            ctx.eventSource.emit(ctx.eventTypes.FORCE_SET_BACKGROUND, {
                url: `url("backgrounds/${encoded}")`,
                path: bgFile,
            });
            return;
        }

        const $el = $('#bg_menu_content .bg_example, #bg_custom_content .bg_example').filter(function () {
            return $(this).attr('bgfile') === bgFile;
        }).first();

        if ($el.length) { $el.trigger('click'); return; }
        $('#bg1').css('background-image', `url("backgrounds/${encodeURIComponent(bgFile)}")`);
    }

    function applyThemeByName(themeName) {
        if (!themeName) return false;
        const $select = $('#themes');
        if (!$select.length) return false;
        const exists = $select.find('option').toArray().some(opt => opt.value === themeName);
        if (!exists) return false;
        if (String($select.val()) !== themeName) {
            $select.val(themeName).trigger('change');
        }
        return true;
    }

    // ==================== 可视化背景图选择弹窗 ====================

    async function openVisualBgPicker(currentBg, onPicked) {
        $('#tsb-bgpicker-overlay').remove();
        const mode = detectThemeMode();

        const $modal = $(`
            <div class="tsb-submodal-overlay" id="tsb-bgpicker-overlay" data-tsb-mode="${mode}">
                <div class="tsb-submodal-box" role="dialog" aria-modal="true">
                    <div class="tsb-modal-header">
                        <div class="tsb-modal-title" style="font-size:14.5px;">
                            <i class="fa-solid fa-images"></i>
                            <span>选择背景图</span>
                        </div>
                        <button type="button" class="tsb-btn tsb-btn-icon" id="tsb-bgpicker-close">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                    <div style="padding:4px 14px 8px 14px; flex-shrink:0;">
                        <div class="tsb-search-wrap">
                            <i class="fa-solid fa-magnifying-glass"></i>
                            <input type="text" class="tsb-input" id="tsb-bgpicker-search" placeholder="筛选文件名…">
                        </div>
                    </div>
                    <div class="tsb-modal-body" id="tsb-bgpicker-body" style="padding:6px 14px;">
                        <div class="tsb-empty">加载中…</div>
                    </div>
                    <div class="tsb-modal-footer">
                        <span class="tsb-hint" id="tsb-bgpicker-count"></span>
                        <button type="button" class="tsb-btn tsb-footer-close-btn" id="tsb-bgpicker-cancel">取消</button>
                    </div>
                </div>
            </div>
        `);

        $('body').append($modal);

        const closePicker = () => $modal.remove();
        $modal.on('click', function (e) { if (e.target === this) closePicker(); });
        $modal.on('click', '#tsb-bgpicker-close, #tsb-bgpicker-cancel', closePicker);

        const bgs = await fetchAllBackgroundsLazy();

        const renderGrid = (filterText = '') => {
            const q = filterText.trim().toLowerCase();
            const list = bgs.filter(bg => !q || bg.toLowerCase().includes(q));
            $('#tsb-bgpicker-count').text(`共 ${list.length} 张`);

            let html = `<div class="tsb-bg-grid">`;
            if (!q) {
                html += `
                    <div class="tsb-bg-tile ${!currentBg ? 'is-selected' : ''}" data-bg="">
                        <div class="tsb-bg-tile-none"><i class="fa-solid fa-ban"></i></div>
                        <div class="tsb-bg-tile-name">不修改背景</div>
                    </div>
                `;
            }

            for (const bg of list) {
                const thumb = getBgThumbUrl(bg);
                const full = getBgFullUrl(bg);
                const shortName = bg.split('/').pop() || bg;
                html += `
                    <div class="tsb-bg-tile ${bg === currentBg ? 'is-selected' : ''}" data-bg="${escapeHtml(bg)}" title="${escapeHtml(bg)}">
                        <img src="${escapeHtml(thumb)}" data-fallback="${escapeHtml(full)}" loading="lazy" decoding="async" alt="${escapeHtml(shortName)}" onerror="if(this.dataset.fallback && !this.dataset.retried){this.dataset.retried='1';this.src=this.dataset.fallback;}">
                        <div class="tsb-bg-tile-name">${escapeHtml(shortName)}</div>
                    </div>
                `;
            }
            html += `</div>`;
            $('#tsb-bgpicker-body').html(html);
        };

        renderGrid('');

        let bgTimer = null;
        $modal.on('input', '#tsb-bgpicker-search', function () {
            const v = String($(this).val() || '');
            clearTimeout(bgTimer);
            bgTimer = setTimeout(() => renderGrid(v), 120);
        });

        $modal.on('click', '.tsb-bg-tile', function () {
            const picked = String($(this).attr('data-bg') ?? '');
            closePicker();
            if (typeof onPicked === 'function') onPicked(picked);
        });
    }

    // ==================== 核心联动逻辑（支持多脚本互斥单选 & 多独立方案防冲突） ====================

    function getManagedScriptIdSet(bindings) {
        const managed = new Set();
        for (const b of bindings) {
            for (const id of (b.scriptIds || [])) managed.add(id);
        }
        return managed;
    }

    function resolveTargetScriptIds(binding, overrideSingleId = null) {
        if (!binding || !Array.isArray(binding.scriptIds) || binding.scriptIds.length === 0) {
            return new Set();
        }
        if (binding.scriptMode === 'single' && binding.scriptIds.length > 1) {
            const chosen = (overrideSingleId && binding.scriptIds.includes(overrideSingleId))
                ? overrideSingleId
                : (binding.preferredScriptId && binding.scriptIds.includes(binding.preferredScriptId)
                    ? binding.preferredScriptId
                    : binding.scriptIds[0]);
            return new Set([chosen]);
        }
        return new Set(binding.scriptIds);
    }

    function applyScriptsAndBgForBinding(binding, { applyBg = true, fallbackThemeName = '', overrideSingleId = null } = {}) {
        const settings = getSettings();
        if (!settings.enabled) return;

        if (binding && overrideSingleId && Array.isArray(binding.scriptIds) && binding.scriptIds.includes(overrideSingleId)) {
            binding.preferredScriptId = overrideSingleId;
        }

        const targetIds = resolveTargetScriptIds(binding, overrideSingleId);
        const managedIds = getManagedScriptIdSet(settings.bindings);
        let changedCount = 0;

        if (isTavernHelperReady() && (targetIds.size > 0 || (settings.exclusiveScripts && managedIds.size > 0))) {
            const trees = getScriptTreesSafe('global', false);
            let dirty = false;

            if (settings.exclusiveScripts) {
                for (const item of trees) {
                    if (item.type === 'folder') {
                        if (managedIds.has(item.id) && !targetIds.has(item.id) && item.enabled) {
                            item.enabled = false;
                            dirty = true;
                            changedCount++;
                        }
                        for (const sub of (item.scripts || [])) {
                            if (managedIds.has(sub.id) && !targetIds.has(sub.id) && sub.enabled) {
                                sub.enabled = false;
                                dirty = true;
                                changedCount++;
                            }
                        }
                    } else if (managedIds.has(item.id) && !targetIds.has(item.id) && item.enabled) {
                        item.enabled = false;
                        dirty = true;
                        changedCount++;
                    }
                }
            }

            for (const item of trees) {
                if (item.type === 'folder') {
                    if (targetIds.has(item.id) && !item.enabled) {
                        item.enabled = true;
                        dirty = true;
                        changedCount++;
                    }
                    let hasTargetedChild = false;
                    for (const sub of (item.scripts || [])) {
                        if (targetIds.has(sub.id)) {
                            hasTargetedChild = true;
                            if (!sub.enabled) {
                                sub.enabled = true;
                                dirty = true;
                                changedCount++;
                            }
                        }
                    }
                    if (hasTargetedChild && !item.enabled) {
                        item.enabled = true;
                        dirty = true;
                    }
                } else if (targetIds.has(item.id) && !item.enabled) {
                    item.enabled = true;
                    dirty = true;
                    changedCount++;
                }
            }

            if (dirty) replaceScriptTreesSafe(trees, 'global');
        }

        if (applyBg && binding?.background) applyBackground(binding.background);

        if (binding) {
            settings.activeBindingId = binding.id;
            saveSettings();
            const label = getBindingDisplayName(binding);
            const extras = [];
            if (targetIds.size > 0) {
                if (binding.scriptMode === 'single' && binding.scriptIds.length > 1) {
                    const trees = getScriptTreesSafe('global', true);
                    const idx = indexScriptTrees(trees);
                    const onlyId = Array.from(targetIds)[0];
                    const sName = idx.get(onlyId)?.item?.name || '1 个脚本';
                    extras.push(`单选「${sName}」`);
                } else {
                    extras.push(`${targetIds.size} 个脚本`);
                }
            }
            if (applyBg && binding.background) extras.push('背景');
            if (extras.length > 0) notify(`已应用「${label}」：${extras.join(' + ')}`, 'success');
        } else {
            settings.activeBindingId = '';
            saveSettings();
            if (changedCount > 0) {
                notify(`已切换「${fallbackThemeName}」，关闭 ${changedCount} 个专属脚本`, 'info');
            }
        }
    }

    function applyFullBinding(binding, { overrideSingleId = null } = {}) {
        if (!binding) return;
        isApplying = true;
        try {
            if (binding.theme) {
                applyThemeByName(binding.theme);
                lastKnownTheme = binding.theme;
            }
            applyScriptsAndBgForBinding(binding, { applyBg: true, overrideSingleId });
        } finally {
            setTimeout(() => {
                isApplying = false;
                syncThemeModeToElements();
            }, 150);
        }
    }

    function openMultiProfileChooser(themeName, matchedBindings) {
        $('#tsb-chooser-overlay').remove();
        const settings = getSettings();
        const mode = detectThemeMode();
        const scriptIndex = indexScriptTrees(getScriptTreesSafe('global', true));

        const options = [];
        for (const b of matchedBindings) {
            const title = getBindingDisplayName(b);
            if (b.scriptMode === 'single' && Array.isArray(b.scriptIds) && b.scriptIds.length > 1) {
                for (const sid of b.scriptIds) {
                    const sName = scriptIndex.get(sid)?.item?.name || '未命名脚本';
                    const isPicked = settings.activeBindingId === b.id && (b.preferredScriptId || b.scriptIds[0]) === sid;
                    options.push({
                        binding: b,
                        singleScriptId: sid,
                        title: sName,
                        sub: title !== themeName ? `所属方案：${title}` : '',
                        badge: '单选美化',
                        isActive: isPicked,
                    });
                }
            } else {
                const cnt = (b.scriptIds || []).length;
                options.push({
                    binding: b,
                    singleScriptId: null,
                    title,
                    sub: b.note || '',
                    badge: `${cnt} 脚本`,
                    isActive: settings.activeBindingId === b.id,
                });
            }
        }

        const cardsHtml = options.map((opt, idx) => `
            <button type="button" class="tsb-check-item ${opt.isActive ? 'is-selected' : ''}" data-opt-idx="${idx}" style="width:100%; text-align:left; justify-content:space-between;">
                <span style="display:flex;flex-direction:column;gap:2px;min-width:0;flex:1;">
                    <strong style="font-size:13.5px;">${escapeHtml(opt.title)}</strong>
                    ${opt.sub ? `<span class="tsb-hint">${escapeHtml(opt.sub)}</span>` : ''}
                </span>
                <span class="tsb-badge tsb-badge-accent">${escapeHtml(opt.badge)}</span>
            </button>
        `).join('');

        const $chooser = $(`
            <div class="tsb-submodal-overlay" id="tsb-chooser-overlay" data-tsb-mode="${mode}">
                <div class="tsb-submodal-box is-compact" role="dialog" aria-modal="true">
                    <div class="tsb-modal-header">
                        <div class="tsb-modal-title" style="font-size:14.5px;">
                            <i class="fa-solid fa-layer-group"></i>
                            <span>选择本次启用的美化</span>
                        </div>
                        <button type="button" class="tsb-btn tsb-btn-icon" id="tsb-chooser-close">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                    <div class="tsb-modal-body" style="padding:6px 14px 12px 14px;">
                        <div class="tsb-hint" style="margin-bottom:8px;">
                            「<strong>${escapeHtml(themeName)}</strong>」下有多个互斥选项（仅开其一防打架）：
                        </div>
                        <div style="display:flex;flex-direction:column;gap:6px;">
                            ${cardsHtml}
                            <button type="button" class="tsb-check-item" data-opt-idx="__NONE__" style="width:100%; text-align:left; justify-content:space-between;">
                                <span>仅用底主题（关闭专属脚本）</span>
                                <i class="fa-solid fa-ban" style="opacity:0.6;"></i>
                            </button>
                        </div>
                    </div>
                    <div class="tsb-modal-footer">
                        <span></span>
                        <button type="button" class="tsb-btn tsb-footer-close-btn" id="tsb-chooser-cancel">取消</button>
                    </div>
                </div>
            </div>
        `);

        $('body').append($chooser);
        const closeChooser = () => $chooser.remove();
        $chooser.on('click', function (e) { if (e.target === this) closeChooser(); });
        $chooser.on('click', '#tsb-chooser-close, #tsb-chooser-cancel', closeChooser);
        $chooser.on('click', '[data-opt-idx]', function () {
            const raw = String($(this).data('opt-idx'));
            closeChooser();
            isApplying = true;
            try {
                if (raw === '__NONE__') {
                    applyScriptsAndBgForBinding(null, { applyBg: false, fallbackThemeName: themeName });
                } else {
                    const opt = options[Number(raw)];
                    if (opt) {
                        applyScriptsAndBgForBinding(opt.binding, {
                            applyBg: true,
                            overrideSingleId: opt.singleScriptId,
                        });
                    }
                }
            } finally {
                setTimeout(() => { isApplying = false; }, 120);
            }
        });
    }

    function handleThemeChanged(themeName, { force = false } = {}) {
        setTimeout(syncThemeModeToElements, 120);
        if (!themeName) return;
        if (!force && themeName === lastKnownTheme) return;
        lastKnownTheme = themeName;

        if (isApplying) return;
        const settings = getSettings();
        if (!settings.enabled) return;

        const matched = settings.bindings.filter(b => b.theme === themeName);

        if (matched.length === 0) {
            isApplying = true;
            try {
                applyScriptsAndBgForBinding(null, { applyBg: false, fallbackThemeName: themeName });
            } finally {
                setTimeout(() => { isApplying = false; }, 150);
            }
        } else if (matched.length === 1 && !(matched[0].scriptMode === 'single' && (matched[0].scriptIds?.length || 0) > 1)) {
            isApplying = true;
            try {
                applyScriptsAndBgForBinding(matched[0], { applyBg: true });
            } finally {
                setTimeout(() => { isApplying = false; }, 150);
            }
        } else {
            openMultiProfileChooser(themeName, matched);
        }
    }

    function onThemeDropdownChanged() {
        handleThemeChanged(getCurrentTheme(), { force: false });
    }

    function onSettingsUpdatedCheckTheme() {
        ensureDirectThemeListener();
        const themeName = getCurrentTheme();
        if (themeName && themeName !== lastKnownTheme) {
            handleThemeChanged(themeName, { force: false });
        }
    }

    function ensureDirectThemeListener() {
        const $el = $('#themes');
        if ($el.length && !$el.data('tsbBound')) {
            $el.data('tsbBound', true);
            $el.on('change.tsb_direct', onThemeDropdownChanged);
        }
    }

    function onChatChanged() {
        if (isApplying) return;
        const settings = getSettings();
        if (!settings.enabled || !settings.autoSwitchOnChar) return;
        const avatar = getCurrentCharacterAvatar();
        if (!avatar) return;
        const matched = settings.bindings.find(b => Array.isArray(b.characters) && b.characters.includes(avatar));
        if (matched) applyFullBinding(matched);
    }

    // ==================== 分组管理核心操作 ====================

    function moveScriptsToFolder(targetType, scriptIds, destFolderId, { markPinned = true } = {}) {
        const idSet = new Set(scriptIds);
        if (idSet.size === 0) return false;

        const trees = getScriptTreesSafe(targetType, false);
        const extracted = [];
        const nextTrees = [];

        for (const item of trees) {
            if (item.type === 'folder') {
                const remain = [];
                for (const sub of (item.scripts || [])) {
                    if (idSet.has(sub.id)) extracted.push(sub);
                    else remain.push(sub);
                }
                item.scripts = remain;
                nextTrees.push(item);
            } else {
                if (idSet.has(item.id)) extracted.push(item);
                else nextTrees.push(item);
            }
        }

        if (extracted.length === 0) return false;

        if (!destFolderId || destFolderId === '__ROOT__') {
            nextTrees.push(...extracted);
        } else {
            const folder = nextTrees.find(x => x.type === 'folder' && x.id === destFolderId);
            if (!folder) return false;
            folder.scripts = [...(folder.scripts || []), ...extracted];
        }

        const ok = replaceScriptTreesSafe(nextTrees, targetType);
        if (ok && markPinned) setScriptsPinned(scriptIds, true);
        return ok;
    }

    function createFolder(targetType, name, color = FOLDER_COLORS[0], initialScriptIds = []) {
        const cleanName = String(name || '').trim();
        if (!cleanName) return null;

        const trees = getScriptTreesSafe(targetType, false);
        const newFolder = {
            type: 'folder',
            enabled: true,
            name: cleanName,
            id: uuid(),
            icon: 'fa-solid fa-folder',
            color: color || FOLDER_COLORS[0],
            scripts: [],
        };

        trees.unshift(newFolder);
        if (!replaceScriptTreesSafe(trees, targetType)) return null;

        if (initialScriptIds.length > 0) {
            moveScriptsToFolder(targetType, initialScriptIds, newFolder.id, { markPinned: true });
        }
        return newFolder;
    }

    function renameFolder(targetType, folderId, newName, newColor) {
        const trees = getScriptTreesSafe(targetType, false);
        const folder = trees.find(x => x.type === 'folder' && x.id === folderId);
        if (!folder) return false;
        if (newName && newName.trim()) folder.name = newName.trim();
        if (newColor) folder.color = newColor;
        return replaceScriptTreesSafe(trees, targetType);
    }

    function dissolveFolder(targetType, folderId) {
        const trees = getScriptTreesSafe(targetType, false);
        const idx = trees.findIndex(x => x.type === 'folder' && x.id === folderId);
        if (idx === -1) return false;
        const folder = trees[idx];
        const children = Array.isArray(folder.scripts) ? folder.scripts : [];
        trees.splice(idx, 1, ...children);

        const s = getSettings();
        if (s.folderMeta && s.folderMeta[folderId]) {
            delete s.folderMeta[folderId];
            saveSettings();
        }
        return replaceScriptTreesSafe(trees, targetType);
    }

    function toggleItemEnabled(targetType, id, enabled) {
        const trees = getScriptTreesSafe(targetType, false);
        let changed = false;
        for (const item of trees) {
            if (item.id === id) {
                item.enabled = enabled;
                changed = true;
                break;
            }
            if (item.type === 'folder') {
                const sub = (item.scripts || []).find(s => s.id === id);
                if (sub) {
                    sub.enabled = enabled;
                    if (enabled && !item.enabled) item.enabled = true;
                    changed = true;
                    break;
                }
            }
        }
        return changed ? replaceScriptTreesSafe(trees, targetType) : false;
    }

    function batchToggleScripts(targetType, scriptIds, enabled) {
        const idSet = new Set(scriptIds);
        const trees = getScriptTreesSafe(targetType, false);
        let changed = false;
        for (const item of trees) {
            if (item.type === 'folder') {
                let childTurnedOn = false;
                for (const sub of (item.scripts || [])) {
                    if (idSet.has(sub.id)) {
                        sub.enabled = enabled;
                        if (enabled) childTurnedOn = true;
                        changed = true;
                    }
                }
                if (childTurnedOn && !item.enabled) item.enabled = true;
            } else if (idSet.has(item.id)) {
                item.enabled = enabled;
                changed = true;
            }
        }
        return changed ? replaceScriptTreesSafe(trees, targetType) : false;
    }

    function autoGroupByThemeBindings() {
        const settings = getSettings();
        if (!settings.bindings.length) {
            notify('暂无美化方案', 'warning');
            return false;
        }
        const trees = getScriptTreesSafe('global', false);
        const index = indexScriptTrees(trees);
        const existingFolderNames = new Set(trees.filter(x => x.type === 'folder').map(x => x.name));

        // 预先统计将要移动的脚本与新建的分组，弹出确认防止误触
        const plan = [];
        let previewMoveCount = 0;
        let previewNewFolders = 0;
        const plannedFolderNames = new Set(existingFolderNames);

        for (let i = 0; i < settings.bindings.length; i++) {
            const b = settings.bindings[i];
            if (!Array.isArray(b.scriptIds) || b.scriptIds.length === 0) continue;

            const folderName = `🎨 ${getBindingDisplayName(b)}`;
            const scriptIdsToMove = b.scriptIds.filter(id => {
                const entry = index.get(id);
                if (!entry || entry.kind !== 'script') return false;
                // 已经在目标文件夹里的就不重复计数
                if (entry.parent && entry.parent.name === folderName) return false;
                return true;
            });
            if (scriptIdsToMove.length === 0) continue;

            if (!plannedFolderNames.has(folderName)) {
                plannedFolderNames.add(folderName);
                previewNewFolders++;
            }
            previewMoveCount += scriptIdsToMove.length;
            plan.push({ binding: b, folderName, scriptIdsToMove, colorIdx: i });
        }

        if (previewMoveCount === 0) {
            notify('所有绑定脚本都已在对应美化分组中', 'info');
            return false;
        }

        const folderTip = previewNewFolders > 0 ? `，并新建 ${previewNewFolders} 个美化文件夹` : '';
        if (!confirm(`确定执行「按美化归组」吗？\n将把 ${previewMoveCount} 个已绑定脚本归入对应文件夹${folderTip}。`)) {
            return false;
        }

        let movedTotal = 0;
        for (const step of plan) {
            const curTrees = getScriptTreesSafe('global', false);
            let folder = curTrees.find(x => x.type === 'folder' && x.name === step.folderName);
            if (!folder) {
                folder = createFolder('global', step.folderName, FOLDER_COLORS[step.colorIdx % FOLDER_COLORS.length]);
            }
            if (folder && moveScriptsToFolder('global', step.scriptIdsToMove, folder.id, { markPinned: true })) {
                if (step.binding.sourceUrl) {
                    settings.folderMeta[folder.id] = { ...(settings.folderMeta[folder.id] || {}), sourceUrl: step.binding.sourceUrl };
                }
                movedTotal += step.scriptIdsToMove.length;
            }
        }

        if (movedTotal > 0) {
            saveSettings();
            notify(`已按方案归组 ${movedTotal} 个脚本`, 'success');
            return true;
        }
        return false;
    }

    // ==================== 酒馆助手原生页面清透胶囊工具条 ====================

    function removeTavernHelperInjectedBars() {
        $('.tsb-th-inject-bar').remove();
    }

    function injectTavernHelperBars() {
        const settings = getSettings();
        if (!settings.showInTavernHelper) {
            removeTavernHelperInjectedBars();
            return;
        }
        if (!isTavernHelperReady()) return;

        if (settings.packUngroupedToDefault) {
            packUngroupedIntoDefaultFolder('global', { silent: true });
        }

        const mode = detectThemeMode();
        const targets = ['global', 'character', 'preset'];
        for (const target of targets) {
            const $container = $(`.TH-custom-tailwind [data-container-type="${target}"]`).first();
            if (!$container.length) continue;

            const barId = `tsb-th-bar-${target}`;
            const $existing = $(`#${barId}`);
            if ($existing.length) {
                $existing.attr('data-tsb-mode', mode);
                continue;
            }

            const $bar = $(`
                <div class="tsb-th-inject-bar" id="${barId}" data-target="${target}" data-tsb-mode="${mode}">
                    <span class="tsb-th-label"><i class="fa-solid fa-palette"></i> 管家</span>
                    <select class="tsb-th-sort-select">
                        <option value="">排序…</option>
                        <option value="name_asc">首字母 A→Z</option>
                        <option value="name_desc">首字母 Z→A</option>
                        <option value="time_desc">导入 新→旧</option>
                        <option value="time_asc">导入 旧→新</option>
                        <option value="enabled_first">已启用优先</option>
                        ${target === 'global' ? '<option value="bound_first">已绑美化优先</option>' : ''}
                    </select>
                    <button type="button" class="tsb-th-pack-btn">
                        <i class="fa-solid fa-box-archive"></i> 收纳未分组
                    </button>
                    <button type="button" class="tsb-th-smart-btn">
                        <i class="fa-solid fa-wand-magic-sparkles"></i> 智能分组
                    </button>
                    ${target === 'global' ? `
                        <button type="button" class="tsb-th-theme-grp-btn">
                            <i class="fa-solid fa-brush"></i> 按美化归组
                        </button>
                    ` : ''}
                    <button type="button" class="tsb-th-open-btn">
                        <i class="fa-solid fa-folder-tree"></i> 管理
                    </button>
                </div>
            `);

            $bar.find('.tsb-th-sort-select').on('change', function () {
                const sortMode = String($(this).val() || '');
                if (!sortMode) return;
                if (applySortToNativeTrees(target, sortMode)) {
                    const label = $(this).find('option:selected').text();
                    notify(`已按「${label}」排序`, 'success');
                }
                $(this).val('');
            });

            $bar.find('.tsb-th-pack-btn').on('click', () => packUngroupedIntoDefaultFolder(target, { silent: false }));
            $bar.find('.tsb-th-smart-btn').on('click', () => smartAutoGroupScripts(target));
            $bar.find('.tsb-th-theme-grp-btn').on('click', () => autoGroupByThemeBindings());
            $bar.find('.tsb-th-open-btn').on('click', () => { modalState.groupTarget = target; openModal('groups'); });

            const $wrapper = $container.parent();
            if ($wrapper.length) $wrapper.before($bar);
            else $container.before($bar);
        }
    }

    function scheduleTavernHelperInject() {
        if (!getSettings().showInTavernHelper) return;
        clearTimeout(thInjectTimer);
        thInjectTimer = setTimeout(injectTavernHelperBars, 180);
    }

    // ==================== 快捷捆绑浮层（默认首选「新建独立方案」防冲突） ====================

    function openQuickBindDialog(itemId, itemName, isFolder = false) {
        $('#tsb-quickbind-overlay').remove();

        const settings = getSettings();
        const themes = getAllThemes();
        const currentTheme = getCurrentTheme();
        const mode = detectThemeMode();
        const expandedSgSet = new Set();

        const selectedBindingIds = new Set(
            settings.bindings
                .filter(b => Array.isArray(b.scriptIds) && b.scriptIds.includes(itemId))
                .map(b => b.id)
        );

        let qbTab = 'new_independent';
        let newBaseTheme = currentTheme || (themes[0] || '');
        let newProfileName = itemName || '';

        const $qb = $(`
            <div class="tsb-submodal-overlay" id="tsb-quickbind-overlay" data-tsb-mode="${mode}">
                <div class="tsb-submodal-box" role="dialog" aria-modal="true">
                    <div class="tsb-modal-header">
                        <div class="tsb-modal-title" style="font-size:14.5px;">
                            <i class="fa-solid fa-palette"></i>
                            <span>捆绑美化</span>
                        </div>
                        <button type="button" class="tsb-btn tsb-btn-icon" id="tsb-qb-close">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                    <div style="padding:4px 14px 10px 14px; flex-shrink:0;">
                        <div class="tsb-hint" style="margin-bottom:8px;">
                            目标${isFolder ? '分组' : '脚本'}：<strong>${escapeHtml(itemName || '未命名')}</strong>
                        </div>
                        <div class="tsb-tabs">
                            <button type="button" class="tsb-tab active" data-qbtab="new_independent">新建独立方案（防打架）</button>
                            <button type="button" class="tsb-tab" data-qbtab="existing">加入已有方案</button>
                        </div>
                    </div>
                    <div class="tsb-modal-body" id="tsb-qb-body" style="padding:4px 14px 12px 14px;"></div>
                    <div class="tsb-modal-footer">
                        <button type="button" class="tsb-btn" id="tsb-qb-cancel">取消</button>
                        <button type="button" class="tsb-btn-primary" id="tsb-qb-save">
                            <i class="fa-solid fa-check"></i> 保存
                        </button>
                    </div>
                </div>
            </div>
        `);

        $('body').append($qb);

        const renderQbBody = () => {
            const $b = $('#tsb-qb-body');
            if (qbTab === 'existing') {
                if (settings.bindings.length === 0) {
                    $b.html(`<div class="tsb-empty">暂无已有方案，请切换到「新建独立方案」</div>`);
                    return;
                }
                const listHtml = settings.bindings.map(b => {
                    const checked = selectedBindingIds.has(b.id) ? 'checked' : '';
                    const title = getBindingDisplayName(b);
                    const sub = title !== b.theme ? `底主题：${b.theme}` : '';
                    const modeTag = b.scriptMode === 'single' ? '互斥单选' : `${(b.scriptIds || []).length} 脚本`;
                    return `
                        <label class="tsb-check-item ${checked ? 'is-selected' : ''}">
                            <input type="checkbox" class="tsb-qb-exist-cb" value="${escapeHtml(b.id)}" ${checked}>
                            <span style="flex:1;min-width:0;word-break:break-word;">
                                <strong>${escapeHtml(title)}</strong>
                                ${sub ? `<span class="tsb-hint" style="margin-left:6px;">(${escapeHtml(sub)})</span>` : ''}
                            </span>
                            <span class="tsb-badge tsb-badge-muted">${modeTag}</span>
                        </label>
                    `;
                }).join('');
                $b.html(`<div class="tsb-checklist" style="max-height:none;">${listHtml}</div>`);
            } else {
                const renderNewThemePicker = (q = '') => {
                    const res = buildThemePickerHtml({
                        allThemes: themes,
                        selectedSet: new Set(newBaseTheme ? [newBaseTheme] : []),
                        inputType: 'radio',
                        inputName: 'tsb-qb-base-radio',
                        inputClass: 'tsb-qb-base-radio',
                        searchQuery: q,
                        expandedGroupSet: expandedSgSet,
                        themeBindingCounts: getThemeBindingCounts(settings.bindings),
                        currentTheme,
                    });
                    $('#tsb-qb-sg-badge').html(
                        res.detected ? `<span class="tsb-badge tsb-badge-accent"><i class="fa-solid fa-layer-group"></i> 嘎嘎分组</span>` : ''
                    );
                    $('#tsb-qb-theme-list').html(res.html);
                };

                $b.html(`
                    <div class="tsb-field">
                        <label>方案名称（可选）</label>
                        <input type="text" class="tsb-input" id="tsb-qb-prof-name" value="${escapeHtml(newProfileName)}" placeholder="留空则显示底主题名">
                    </div>
                    <div class="tsb-field">
                        <label>
                            <span>选择底主题</span>
                            <span class="tsb-badge tsb-badge-accent" id="tsb-qb-base-preview">${escapeHtml(newBaseTheme || '未选')}</span>
                            <span id="tsb-qb-sg-badge"></span>
                        </label>
                        <div class="tsb-search-wrap" style="margin-bottom:4px;">
                            <i class="fa-solid fa-magnifying-glass"></i>
                            <input type="text" class="tsb-input" id="tsb-qb-theme-search" placeholder="搜分组名或主题名…">
                        </div>
                        <div class="tsb-checklist" id="tsb-qb-theme-list" style="max-height:210px;"></div>
                    </div>
                `);
                renderNewThemePicker('');
                $b.find('#tsb-qb-prof-name').on('input', function () { newProfileName = String($(this).val() || ''); });
                $b.find('#tsb-qb-theme-search').on('input', function () { renderNewThemePicker(String($(this).val() || '')); });
            }
        };

        renderQbBody();

        const closeQb = () => $qb.remove();
        $qb.on('click', function (e) { if (e.target === this) closeQb(); });
        $qb.on('click', '#tsb-qb-close, #tsb-qb-cancel', closeQb);

        $qb.on('click', '[data-qbtab]', function () {
            qbTab = String($(this).data('qbtab'));
            $qb.find('[data-qbtab]').removeClass('active');
            $(this).addClass('active');
            renderQbBody();
        });

        $qb.on('click', '.tsb-sg-head', function () {
            const $g = $(this).closest('.tsb-sg-group');
            const name = String($g.data('sg-name') || '');
            if ($g.hasClass('is-collapsed')) {
                expandedSgSet.add(name);
                $g.removeClass('is-collapsed');
                $(this).find('.fa-chevron-right').removeClass('fa-chevron-right').addClass('fa-chevron-down');
            } else {
                expandedSgSet.delete(name);
                $g.addClass('is-collapsed');
                $(this).find('.fa-chevron-down').removeClass('fa-chevron-down').addClass('fa-chevron-right');
            }
        });

        $qb.on('change', '.tsb-qb-exist-cb', function () {
            const bid = this.value;
            if (this.checked) selectedBindingIds.add(bid);
            else selectedBindingIds.delete(bid);
            $(this).closest('.tsb-check-item').toggleClass('is-selected', this.checked);
        });

        $qb.on('change', '.tsb-qb-base-radio', function () {
            newBaseTheme = this.value;
            $qb.find('#tsb-qb-theme-list .tsb-check-item').removeClass('is-selected');
            $(this).closest('.tsb-check-item').addClass('is-selected');
            $('#tsb-qb-base-preview').text(newBaseTheme);
        });

        $qb.on('click', '#tsb-qb-save', () => {
            if (qbTab === 'existing') {
                for (const b of settings.bindings) {
                    const hasIt = Array.isArray(b.scriptIds) && b.scriptIds.includes(itemId);
                    const shouldHave = selectedBindingIds.has(b.id);
                    if (shouldHave && !hasIt) {
                        b.scriptIds = [...(b.scriptIds || []), itemId];
                        if (b.scriptIds.length > 1 && b.scriptMode !== 'single') {
                            b.scriptMode = 'single';
                            b.preferredScriptId = itemId;
                        }
                    } else if (!shouldHave && hasIt) {
                        b.scriptIds = b.scriptIds.filter(id => id !== itemId);
                    }
                }
                saveSettings();
                closeQb();
                notify('已更新方案归属', 'success');
            } else {
                if (!newBaseTheme) { notify('请选择底主题', 'warning'); return; }
                const profName = newProfileName.trim() || itemName || newBaseTheme;
                settings.bindings.unshift({
                    id: uuid(),
                    name: profName,
                    theme: newBaseTheme,
                    scriptMode: 'all',
                    preferredScriptId: itemId,
                    scriptIds: [itemId],
                    background: '',
                    characters: [],
                    sourceUrl: '',
                    note: '',
                });
                saveSettings();
                closeQb();
                notify(`已新建方案「${profName}」`, 'success');
            }
            if (modalState.activeTab === 'groups') renderGroupsListOnly();
            else renderModal();
        });
    }

    // ==================== 配置导入 / 导出 ====================

    function exportConfigJson() {
        const s = getSettings();
        const payload = {
            exportedAt: new Date().toISOString(),
            version: STORAGE_VERSION,
            bindings: s.bindings,
            folderMeta: s.folderMeta,
            scriptMeta: s.scriptMeta,
            pinnedScriptIds: s.pinnedScriptIds,
            scriptTimestamps: s.scriptTimestamps,
            minGroupSize: s.minGroupSize,
            bindingSort: s.bindingSort,
            groupSort: s.groupSort,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ThemeScript-Binder-backup-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        notify('已导出备份', 'success');
    }

    function importConfigJson() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.onchange = async () => {
            const file = input.files?.[0];
            if (!file) return;
            try {
                const data = JSON.parse(await file.text());
                const s = getSettings();
                if (Array.isArray(data.bindings)) s.bindings = data.bindings;
                if (data.folderMeta && typeof data.folderMeta === 'object') s.folderMeta = data.folderMeta;
                if (data.scriptMeta && typeof data.scriptMeta === 'object') s.scriptMeta = { ...s.scriptMeta, ...data.scriptMeta };
                if (Array.isArray(data.pinnedScriptIds)) s.pinnedScriptIds = data.pinnedScriptIds;
                if (data.scriptTimestamps && typeof data.scriptTimestamps === 'object') {
                    s.scriptTimestamps = { ...s.scriptTimestamps, ...data.scriptTimestamps };
                }
                if (typeof data.minGroupSize === 'number') s.minGroupSize = data.minGroupSize;
                if (typeof data.bindingSort === 'string') s.bindingSort = data.bindingSort;
                if (typeof data.groupSort === 'string') s.groupSort = data.groupSort;
                saveSettings();
                notify('导入成功', 'success');
                renderModal();
            } catch (err) {
                console.error('[ThemeScriptBinder] import failed:', err);
                notify('JSON 格式错误', 'error');
            }
        };
        input.click();
    }

    // ==================== 主弹窗管理 ====================

    function openModal(defaultTab = null) {
        if (defaultTab) modalState.activeTab = defaultTab;
        modalState.isOpen = true;
        modalState.expandedFolders.clear();
        invalidateTreesCache();
        renderModal();

        $(document).off('keydown.tsb').on('keydown.tsb', (e) => {
            if (e.key === 'Escape') {
                if ($('#tsb-bgpicker-overlay').length) $('#tsb-bgpicker-overlay').remove();
                else if ($('#tsb-quickbind-overlay').length) $('#tsb-quickbind-overlay').remove();
                else if ($('#tsb-chooser-overlay').length) $('#tsb-chooser-overlay').remove();
                else closeModal();
            }
        });
    }

    function closeModal() {
        modalState.isOpen = false;
        modalState.editingBindingId = null;
        modalState.selectedScriptIds.clear();
        modalState.batchMode = false;
        invalidateTreesCache();
        $(document).off('keydown.tsb');
        $('#tsb-bgpicker-overlay, #tsb-quickbind-overlay, #tsb-chooser-overlay, #tsb-modal-overlay').remove();
    }

    function renderModal() {
        if (!modalState.isOpen) return;
        const mode = detectThemeMode();

        let $overlay = $('#tsb-modal-overlay');
        if (!$overlay.length) {
            $overlay = $(`
                <div id="tsb-modal-overlay" data-tsb-mode="${mode}">
                    <div id="tsb-modal" role="dialog" aria-modal="true">
                        <div class="tsb-modal-header">
                            <div class="tsb-modal-title">
                                <i class="fa-solid fa-palette"></i>
                                <span>主题脚本管家</span>
                            </div>
                            <button type="button" class="tsb-btn tsb-btn-icon" id="tsb-close-btn" title="关闭">
                                <i class="fa-solid fa-xmark"></i>
                            </button>
                        </div>
                        <div class="tsb-tabs-wrap">
                            <div class="tsb-tabs">
                                <button type="button" class="tsb-tab" data-tab="bindings">
                                    <i class="fa-solid fa-link"></i> 主题捆绑
                                </button>
                                <button type="button" class="tsb-tab" data-tab="groups">
                                    <i class="fa-solid fa-folder-tree"></i> 脚本分组
                                </button>
                                <button type="button" class="tsb-tab" data-tab="settings">
                                    <i class="fa-solid fa-sliders"></i> 联动设置
                                </button>
                            </div>
                        </div>
                        <div class="tsb-modal-body" id="tsb-modal-body"></div>
                        <div class="tsb-modal-footer">
                            <span class="tsb-hint" id="tsb-footer-status"></span>
                            <button type="button" class="tsb-btn tsb-footer-close-btn" id="tsb-footer-close-btn">
                                关闭面板
                            </button>
                        </div>
                    </div>
                </div>
            `);
            $('body').append($overlay);

            $overlay.on('click', function (e) { if (e.target === this) closeModal(); });
            $overlay.on('click', '#tsb-close-btn, #tsb-footer-close-btn', closeModal);
            $overlay.on('click', '.tsb-tab', function () {
                const nextTab = $(this).data('tab');
                if (nextTab === modalState.activeTab) return;
                modalState.activeTab = nextTab;
                modalState.editingBindingId = null;
                renderModal();
            });
        } else {
            $overlay.attr('data-tsb-mode', mode);
        }

        $overlay.find('.tsb-tab').removeClass('active');
        $overlay.find(`.tsb-tab[data-tab="${modalState.activeTab}"]`).addClass('active');

        const $body = $('#tsb-modal-body');
        if (modalState.activeTab === 'bindings') renderBindingsTab($body);
        else if (modalState.activeTab === 'groups') renderGroupsTab($body);
        else renderSettingsTab($body);
    }

    // ==================== Tab 1: 主题捆绑 ====================

    function renderBindingsTab($body) {
        const settings = getSettings();
        const currentTheme = getCurrentTheme();

        $body.html(`
            <div class="tsb-toolbar">
                <button type="button" class="tsb-btn-primary tsb-btn-sm" id="tsb-add-binding-btn">
                    <i class="fa-solid fa-plus"></i> 新建方案
                </button>
                <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-capture-current-btn">
                    <i class="fa-solid fa-wand-magic-sparkles"></i> 抓取当前状态
                </button>
                <select class="tsb-select" id="tsb-binding-sort" style="margin-left:auto; font-size:12px; padding:6px 10px;">
                    <option value="current_first" ${settings.bindingSort === 'current_first' ? 'selected' : ''}>当前使用优先</option>
                    <option value="default" ${settings.bindingSort === 'default' ? 'selected' : ''}>最新创建优先</option>
                    <option value="name_asc" ${settings.bindingSort === 'name_asc' ? 'selected' : ''}>名称 A→Z</option>
                    <option value="name_desc" ${settings.bindingSort === 'name_desc' ? 'selected' : ''}>名称 Z→A</option>
                    <option value="scripts_desc" ${settings.bindingSort === 'scripts_desc' ? 'selected' : ''}>脚本数 多→少</option>
                </select>
            </div>

            <div class="tsb-toolbar">
                <div class="tsb-search-wrap">
                    <i class="fa-solid fa-magnifying-glass"></i>
                    <input type="text" class="tsb-input" id="tsb-binding-search" value="${escapeHtml(modalState.bindingSearch)}" placeholder="搜方案名、底主题、脚本、备注或原帖…">
                </div>
            </div>

            ${!isTavernHelperReady() ? `<div class="tsb-card" style="border-color:var(--tsb-warn);"><i class="fa-solid fa-triangle-exclamation"></i> 未检测到酒馆助手 (JS-Slash-Runner)</div>` : ''}

            <div id="tsb-binding-editor-slot"></div>
            <div id="tsb-bindings-list"></div>
        `);

        $('#tsb-footer-status').html(`当前主题：<strong>${escapeHtml(currentTheme || '未知')}</strong>`);

        renderBindingEditorSlot();
        renderBindingsListOnly();

        $body.find('#tsb-add-binding-btn').on('click', () => {
            modalState.editingBindingId = 'NEW';
            renderBindingEditorSlot();
        });

        $body.find('#tsb-capture-current-btn').on('click', () => {
            const theme = getCurrentTheme();
            if (!theme) { notify('未获取到当前主题', 'warning'); return; }
            const curScripts = getCurrentlyEnabledGlobalScriptIds();
            const curBg = getCurrentBackground();
            const curChar = getCurrentCharacterAvatar();

            const newB = {
                id: uuid(),
                name: '',
                theme,
                scriptMode: curScripts.length > 1 ? 'single' : 'all',
                preferredScriptId: curScripts[0] || '',
                scriptIds: curScripts,
                background: curBg || '',
                characters: curChar ? [curChar] : [],
                sourceUrl: '',
                note: '',
            };
            settings.bindings.unshift(newB);
            modalState.editingBindingId = newB.id;
            saveSettings();
            notify(`已抓取 ${curScripts.length} 个脚本`, 'success');
            renderBindingEditorSlot();
            renderBindingsListOnly();
        });

        $body.find('#tsb-binding-sort').on('change', function () {
            settings.bindingSort = String($(this).val());
            saveSettings();
            renderBindingsListOnly();
        });

        $body.find('#tsb-binding-search').on('input', function () {
            const val = String($(this).val() || '');
            clearTimeout(searchDebounceTimer);
            searchDebounceTimer = setTimeout(() => {
                modalState.bindingSearch = val;
                renderBindingsListOnly();
            }, 150);
        });

        $body.find('#tsb-bindings-list')
            .on('click', '.tsb-apply-binding-btn', function () {
                const b = settings.bindings.find(x => x.id === $(this).data('id'));
                if (b) {
                    applyFullBinding(b);
                    $('#tsb-footer-status').html(`当前主题：<strong>${escapeHtml(getCurrentTheme() || '未知')}</strong>`);
                    renderBindingsListOnly();
                }
            })
            .on('click', '.tsb-pick-single-pill', function () {
                const bid = String($(this).data('binding-id'));
                const sid = String($(this).data('script-id'));
                const b = settings.bindings.find(x => x.id === bid);
                if (b) {
                    applyFullBinding(b, { overrideSingleId: sid });
                    $('#tsb-footer-status').html(`当前主题：<strong>${escapeHtml(getCurrentTheme() || '未知')}</strong>`);
                    renderBindingsListOnly();
                }
            })
            .on('click', '.tsb-edit-binding-btn', function () {
                modalState.editingBindingId = $(this).data('id');
                renderBindingEditorSlot();
                document.getElementById('tsb-binding-editor-slot')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            })
            .on('click', '.tsb-del-binding-btn', function () {
                const id = $(this).data('id');
                const b = settings.bindings.find(x => x.id === id);
                if (!b) return;
                if (!confirm(`确定删除方案「${getBindingDisplayName(b)}」吗？`)) return;
                settings.bindings = settings.bindings.filter(x => x.id !== id);
                if (settings.activeBindingId === id) settings.activeBindingId = '';
                if (modalState.editingBindingId === id) {
                    modalState.editingBindingId = null;
                    renderBindingEditorSlot();
                }
                saveSettings();
                renderBindingsListOnly();
            })
            .on('click', '.tsb-open-source-btn', function () {
                openSourceLink($(this).data('url'));
            });
    }

    function renderBindingsListOnly() {
        const $list = $('#tsb-bindings-list');
        if (!$list.length) return;

        const settings = getSettings();
        const currentTheme = getCurrentTheme();
        const globalTrees = getScriptTreesSafe('global', true);
        const scriptIndex = indexScriptTrees(globalTrees);
        const allChars = getAllCharacters();
        const charMap = new Map(allChars.map(c => [c.avatar, c.name]));
        const themeCounts = getThemeBindingCounts(settings.bindings);

        const isBindingActive = (b) => {
            if (settings.activeBindingId) return b.id === settings.activeBindingId;
            return b.theme === currentTheme && (themeCounts.get(b.theme) || 0) === 1;
        };

        const q = modalState.bindingSearch.trim().toLowerCase();
        let list = settings.bindings.slice();

        if (q) {
            list = list.filter(b => {
                if (getBindingDisplayName(b).toLowerCase().includes(q)) return true;
                if ((b.theme || '').toLowerCase().includes(q)) return true;
                if ((b.note || '').toLowerCase().includes(q)) return true;
                if ((b.sourceUrl || '').toLowerCase().includes(q)) return true;
                for (const sid of (b.scriptIds || [])) {
                    const entry = scriptIndex.get(sid);
                    if (entry && (entry.item.name || '').toLowerCase().includes(q)) return true;
                }
                return false;
            });
        }

        const sortMode = settings.bindingSort || 'current_first';
        if (sortMode === 'current_first') {
            list.sort((a, b) => {
                const aAct = isBindingActive(a) ? 2 : (a.theme === currentTheme ? 1 : 0);
                const bAct = isBindingActive(b) ? 2 : (b.theme === currentTheme ? 1 : 0);
                return bAct - aAct;
            });
        } else if (sortMode === 'name_asc') {
            list.sort((a, b) => zhCollator.compare(getBindingDisplayName(a), getBindingDisplayName(b)));
        } else if (sortMode === 'name_desc') {
            list.sort((a, b) => zhCollator.compare(getBindingDisplayName(b), getBindingDisplayName(a)));
        } else if (sortMode === 'scripts_desc') {
            list.sort((a, b) => (b.scriptIds?.length || 0) - (a.scriptIds?.length || 0));
        }

        if (list.length === 0) {
            $list.html(`
                <div class="tsb-empty">
                    <p>${q ? '没有匹配的方案' : '暂无美化方案'}</p>
                    ${!q ? '<p>点击「新建方案」或「抓取当前状态」开始配置</p>' : ''}
                </div>
            `);
            return;
        }

        $list.html(list.map(b => {
            const active = isBindingActive(b);
            const title = getBindingDisplayName(b);
            const showBaseSub = b.name && b.name.trim() && b.name.trim() !== b.theme;
            const sharedCount = themeCounts.get(b.theme) || 1;
            const isSingleMode = b.scriptMode === 'single' && (b.scriptIds?.length || 0) > 1;
            const preferredId = (b.preferredScriptId && b.scriptIds?.includes(b.preferredScriptId))
                ? b.preferredScriptId
                : (b.scriptIds?.[0] || '');

            const scriptBadges = (b.scriptIds || []).map(id => {
                const entry = scriptIndex.get(id);
                if (!entry) return `<span class="tsb-badge tsb-badge-muted"><i class="fa-solid fa-question"></i> 已删除脚本</span>`;
                const sUrl = getItemSourceUrl(id);
                const linkBtn = sUrl
                    ? `<button type="button" class="tsb-pill-link-btn tsb-open-source-btn" data-url="${escapeHtml(sUrl)}" title="打开/复制此脚本原帖"><i class="fa-solid fa-arrow-up-right-from-square"></i></button>`
                    : '';

                if (isSingleMode) {
                    const isPicked = id === preferredId;
                    if (linkBtn) {
                        return `
                            <span class="tsb-pill-group ${isPicked ? 'is-picked' : ''}">
                                <button type="button" class="tsb-radio-pill tsb-pick-single-pill ${isPicked ? 'is-picked' : ''}" data-binding-id="${escapeHtml(b.id)}" data-script-id="${escapeHtml(id)}" title="点击仅启用此脚本">
                                    <i class="fa-solid ${isPicked ? 'fa-circle-dot' : 'fa-circle'}" style="font-size:10px;"></i>
                                    <span>${escapeHtml(entry.item.name || '未命名')}</span>
                                </button>
                                ${linkBtn}
                            </span>
                        `;
                    }
                    return `
                        <button type="button" class="tsb-radio-pill tsb-pick-single-pill ${isPicked ? 'is-picked' : ''}" data-binding-id="${escapeHtml(b.id)}" data-script-id="${escapeHtml(id)}" title="点击仅启用此脚本">
                            <i class="fa-solid ${isPicked ? 'fa-circle-dot' : 'fa-circle'}" style="font-size:10px;"></i>
                            <span>${escapeHtml(entry.item.name || '未命名')}</span>
                        </button>
                    `;
                }
                const icon = entry.kind === 'folder' ? 'fa-folder' : 'fa-code';
                if (linkBtn) {
                    return `
                        <span class="tsb-pill-group">
                            <span class="tsb-badge tsb-badge-accent"><i class="fa-solid ${icon}"></i> ${escapeHtml(entry.item.name || '未命名')}</span>
                            ${linkBtn}
                        </span>
                    `;
                }
                return `<span class="tsb-badge tsb-badge-accent"><i class="fa-solid ${icon}"></i> ${escapeHtml(entry.item.name || '未命名')}</span>`;
            }).join('');

            const bgBadge = b.background ? `<span class="tsb-badge"><i class="fa-solid fa-image"></i> ${escapeHtml(b.background.split('/').pop() || b.background)}</span>` : '';
            const charBadges = (b.characters || []).map(av => `<span class="tsb-badge"><i class="fa-solid fa-user"></i> ${escapeHtml(charMap.get(av) || av)}</span>`).join('');
            const sourceBtn = b.sourceUrl
                ? `<button type="button" class="tsb-btn tsb-btn-link tsb-btn-sm tsb-open-source-btn" data-url="${escapeHtml(b.sourceUrl)}">
                       <i class="fa-solid fa-arrow-up-right-from-square"></i> 原帖
                   </button>`
                : '';

            return `
                <div class="tsb-card ${active ? 'is-current' : ''}">
                    <div class="tsb-card-header">
                        <div class="tsb-card-title-col">
                            <div class="tsb-card-title">
                                <i class="fa-solid fa-palette"></i>
                                <span>${escapeHtml(title)}</span>
                                ${active ? '<span class="tsb-badge tsb-badge-accent">使用中</span>' : ''}
                                ${isSingleMode ? '<span class="tsb-badge tsb-badge-muted">互斥单选</span>' : ''}
                            </div>
                            ${(showBaseSub || sharedCount > 1) ? `
                                <div class="tsb-card-sub">
                                    <span>底主题：${escapeHtml(b.theme)}</span>
                                    ${sharedCount > 1 ? `<span class="tsb-badge tsb-badge-muted">独立方案</span>` : ''}
                                </div>
                            ` : ''}
                        </div>
                        <div class="tsb-inline-row" style="gap:5px;">
                            ${sourceBtn}
                            <button type="button" class="tsb-btn-primary tsb-btn-sm tsb-apply-binding-btn" data-id="${escapeHtml(b.id)}">
                                <i class="fa-solid fa-play"></i> 应用
                            </button>
                            <button type="button" class="tsb-btn tsb-btn-icon tsb-edit-binding-btn" data-id="${escapeHtml(b.id)}" title="编辑">
                                <i class="fa-solid fa-pen"></i>
                            </button>
                            <button type="button" class="tsb-btn tsb-btn-danger tsb-btn-icon tsb-del-binding-btn" data-id="${escapeHtml(b.id)}" title="删除">
                                <i class="fa-solid fa-trash"></i>
                            </button>
                        </div>
                    </div>
                    ${b.note ? `<div class="tsb-hint" style="margin-top:5px;">${escapeHtml(b.note)}</div>` : ''}
                    <div class="tsb-badges">
                        ${scriptBadges || '<span class="tsb-badge tsb-badge-muted">未绑定脚本</span>'}
                        ${bgBadge}
                        ${charBadges}
                    </div>
                </div>
            `;
        }).join(''));
    }

    function renderBindingEditorSlot() {
        const $slot = $('#tsb-binding-editor-slot');
        if (!$slot.length) return;

        const editingId = modalState.editingBindingId;
        if (!editingId) { $slot.empty(); return; }

        const settings = getSettings();
        const isNew = editingId === 'NEW';
        const binding = isNew
            ? { id: '', name: '', theme: getCurrentTheme(), scriptMode: 'all', preferredScriptId: '', scriptIds: [], background: '', characters: [], sourceUrl: '', note: '' }
            : (settings.bindings.find(b => b.id === editingId) || { id: '', name: '', theme: '', scriptMode: 'all', preferredScriptId: '', scriptIds: [], background: '', characters: [], sourceUrl: '', note: '' });

        const themes = getAllThemes();
        const currentTheme = getCurrentTheme();
        const themeCounts = getThemeBindingCounts(settings.bindings);
        const globalTrees = getScriptTreesSafe('global', true);
        const allChars = getAllCharacters();
        const selectedScripts = new Set(binding.scriptIds || []);
        const selectedChars = new Set(binding.characters || []);

        let selectedThemeValue = binding.theme || '';
        let selectedBgValue = binding.background || '';
        let selectedScriptMode = binding.scriptMode || 'all';
        const expandedSgSet = new Set();

        const scriptToBindings = buildScriptToBindingsMap(settings.bindings);
        const getOtherBoundBadges = (id) => {
            const others = (scriptToBindings.get(id) || []).filter(x => x.id !== binding.id);
            if (others.length === 0) return '';
            return others.map(x =>
                `<span class="tsb-badge tsb-badge-warn"><i class="fa-solid fa-link"></i> 已绑：${escapeHtml(x.label)}</span>`
            ).join('');
        };

        let scriptChecklistHtml = '';
        if (globalTrees.length === 0) {
            scriptChecklistHtml = `<div class="tsb-hint" style="padding:10px;text-align:center;">暂无全局脚本</div>`;
        } else {
            for (const item of globalTrees) {
                if (item.type === 'folder') {
                    scriptChecklistHtml += `
                        <label class="tsb-check-item" data-search="${escapeHtml((item.name || '').toLowerCase())}">
                            <input type="checkbox" class="tsb-ed-script-cb" value="${escapeHtml(item.id)}" ${selectedScripts.has(item.id) ? 'checked' : ''}>
                            <i class="fa-solid fa-folder" style="color:${escapeHtml(item.color || '#7c9eff')};"></i>
                            <strong>${escapeHtml(item.name || '未命名分组')}</strong>
                            <span class="tsb-hint">(${(item.scripts || []).length})</span>
                            ${getOtherBoundBadges(item.id)}
                        </label>
                    `;
                    for (const sub of (item.scripts || [])) {
                        scriptChecklistHtml += `
                            <label class="tsb-check-item" style="padding-left:24px;" data-search="${escapeHtml((sub.name || '').toLowerCase())}">
                                <input type="checkbox" class="tsb-ed-script-cb" value="${escapeHtml(sub.id)}" ${selectedScripts.has(sub.id) ? 'checked' : ''}>
                                <i class="fa-solid fa-code" style="opacity:0.65;"></i>
                                <span>${escapeHtml(sub.name || '未命名脚本')}</span>
                                ${getOtherBoundBadges(sub.id)}
                            </label>
                        `;
                    }
                } else {
                    scriptChecklistHtml += `
                        <label class="tsb-check-item" data-search="${escapeHtml((item.name || '').toLowerCase())}">
                            <input type="checkbox" class="tsb-ed-script-cb" value="${escapeHtml(item.id)}" ${selectedScripts.has(item.id) ? 'checked' : ''}>
                            <i class="fa-solid fa-code" style="opacity:0.65;"></i>
                            <span>${escapeHtml(item.name || '未命名脚本')}</span>
                            ${getOtherBoundBadges(item.id)}
                        </label>
                    `;
                }
            }
        }

        const charChecklistHtml = allChars.length === 0
            ? `<div class="tsb-hint" style="padding:10px;text-align:center;">暂无角色卡</div>`
            : allChars.map(c => `
                <label class="tsb-check-item" data-search="${escapeHtml(c.name.toLowerCase())}">
                    <input type="checkbox" class="tsb-ed-char-cb" value="${escapeHtml(c.avatar)}" ${selectedChars.has(c.avatar) ? 'checked' : ''}>
                    <span>${escapeHtml(c.name)}</span>
                </label>
            `).join('');

        $slot.html(`
            <div class="tsb-form-section" id="tsb-binding-editor">
                <div class="tsb-card-title" style="margin-bottom:12px;">
                    <i class="fa-solid fa-pen-to-square"></i>
                    <span>${isNew ? '新建方案' : '编辑方案'}</span>
                </div>

                <div class="tsb-field">
                    <label>方案名称（可选，留空则显示底主题名）</label>
                    <input type="text" class="tsb-input" id="tsb-ed-name" value="${escapeHtml(binding.name || '')}" placeholder="例如：默认主题 · 美化集合">
                </div>

                <div class="tsb-field">
                    <label>
                        <span>1. 选择底主题（必选）</span>
                        <span class="tsb-badge tsb-badge-accent" id="tsb-ed-theme-preview">${escapeHtml(selectedThemeValue || '未选')}</span>
                        <span id="tsb-ed-sg-badge"></span>
                    </label>
                    <div class="tsb-search-wrap">
                        <i class="fa-solid fa-magnifying-glass"></i>
                        <input type="text" class="tsb-input" id="tsb-ed-theme-filter" placeholder="搜分组名或主题名…">
                    </div>
                    <div class="tsb-checklist" id="tsb-ed-theme-list"></div>
                </div>

                <div class="tsb-field">
                    <label>2. 脚本开启方式（防止多套美化脚本同时开启打架）</label>
                    <div class="tsb-mode-strip" id="tsb-ed-script-mode">
                        <button type="button" class="tsb-mode-opt ${selectedScriptMode === 'all' ? 'active' : ''}" data-smode="all">
                            <i class="fa-solid fa-layer-group"></i> 全部同开
                        </button>
                        <button type="button" class="tsb-mode-opt ${selectedScriptMode === 'single' ? 'active' : ''}" data-smode="single">
                            <i class="fa-solid fa-circle-dot"></i> 互斥单选（仅开其一）
                        </button>
                    </div>
                    <div id="tsb-ed-conflict-warn"></div>
                </div>

                <div class="tsb-field">
                    <label>3. 捆绑全局脚本 / 分组</label>
                    <div class="tsb-search-wrap">
                        <i class="fa-solid fa-magnifying-glass"></i>
                        <input type="text" class="tsb-input" id="tsb-ed-script-filter" placeholder="搜脚本名…">
                    </div>
                    <div class="tsb-checklist" id="tsb-ed-script-list">${scriptChecklistHtml}</div>
                </div>

                <div class="tsb-field">
                    <label>4. 原帖链接（可选）</label>
                    <input type="url" class="tsb-input" id="tsb-ed-source-url" value="${escapeHtml(binding.sourceUrl || '')}" placeholder="整套同帖时填这里：https://…">
                    <div id="tsb-ed-script-urls-wrap"></div>
                </div>

                <div class="tsb-field">
                    <label>5. 捆绑背景图（可选）</label>
                    <div class="tsb-bg-preview-row" id="tsb-ed-bg-preview"></div>
                </div>

                <div class="tsb-field">
                    <label>6. 捆绑角色卡（可选）</label>
                    <div class="tsb-search-wrap">
                        <i class="fa-solid fa-magnifying-glass"></i>
                        <input type="text" class="tsb-input" id="tsb-ed-char-filter" placeholder="搜角色名…">
                    </div>
                    <div class="tsb-checklist" id="tsb-ed-char-list" style="max-height:140px;">${charChecklistHtml}</div>
                </div>

                <div class="tsb-field">
                    <label>备注（可选）</label>
                    <input type="text" class="tsb-input" id="tsb-ed-note" value="${escapeHtml(binding.note || '')}" placeholder="版本号或使用说明…">
                </div>

                <div class="tsb-inline-row" style="justify-content:flex-end; margin-top:10px;">
                    <button type="button" class="tsb-btn" id="tsb-ed-cancel">取消</button>
                    <button type="button" class="tsb-btn-primary" id="tsb-ed-save">
                        <i class="fa-solid fa-floppy-disk"></i> 保存方案
                    </button>
                </div>
            </div>
        `);

        const $ed = $slot.find('#tsb-binding-editor');

        const scriptIndexForEd = indexScriptTrees(globalTrees);
        const draftScriptUrls = new Map();
        for (const sid of selectedScripts) {
            draftScriptUrls.set(sid, getItemSourceUrl(sid));
        }

        const renderScriptUrlInputs = () => {
            const checkedIds = $ed.find('.tsb-ed-script-cb:checked').toArray().map(el => el.value);
            const $wrap = $ed.find('#tsb-ed-script-urls-wrap');
            if (checkedIds.length === 0) {
                $wrap.empty();
                return;
            }
            const rowsHtml = checkedIds.map(sid => {
                const entry = scriptIndexForEd.get(sid);
                const label = entry?.item?.name || '未命名脚本';
                const isFolder = entry?.kind === 'folder';
                const curVal = draftScriptUrls.has(sid) ? draftScriptUrls.get(sid) : getItemSourceUrl(sid);
                return `
                    <div class="tsb-script-url-row">
                        <span><i class="fa-solid ${isFolder ? 'fa-folder' : 'fa-code'}" style="opacity:0.65;margin-right:4px;"></i>${escapeHtml(label)}</span>
                        <input type="url" class="tsb-input tsb-ed-script-url-input" data-script-id="${escapeHtml(sid)}" data-is-folder="${isFolder ? '1' : '0'}" value="${escapeHtml(curVal)}" placeholder="该脚本独立原帖链接（可选）">
                    </div>
                `;
            }).join('');

            $wrap.html(`
                <div class="tsb-script-urls-box">
                    <div class="tsb-hint">各脚本独立原帖（不同脚本来自不同帖子时分别填，留空不填）：</div>
                    ${rowsHtml}
                </div>
            `);
        };

        const updateConflictTip = () => {
            const checkedCount = $ed.find('.tsb-ed-script-cb:checked').length;
            const $box = $ed.find('#tsb-ed-conflict-warn');
            if (checkedCount >= 2 && selectedScriptMode === 'all') {
                $box.html(`
                    <div class="tsb-conflict-tip">
                        <span>已选 ${checkedCount} 个脚本：若它们都是独立布局美化，建议切为「互斥单选」避免打架</span>
                        <button type="button" class="tsb-btn-primary tsb-btn-sm" id="tsb-ed-switch-single">改为互斥单选</button>
                    </div>
                `);
            } else {
                $box.empty();
            }
            renderScriptUrlInputs();
        };

        const renderThemeList = (filterText = '') => {
            const res = buildThemePickerHtml({
                allThemes: themes,
                selectedSet: new Set(selectedThemeValue ? [selectedThemeValue] : []),
                inputType: 'radio',
                inputName: 'tsb-ed-theme-radio',
                inputClass: 'tsb-ed-theme-radio',
                searchQuery: filterText,
                expandedGroupSet: expandedSgSet,
                themeBindingCounts: themeCounts,
                currentTheme,
            });
            $ed.find('#tsb-ed-sg-badge').html(
                res.detected
                    ? `<span class="tsb-badge tsb-badge-accent"><i class="fa-solid fa-layer-group"></i> 嘎嘎分组 (${res.groupCount})</span>`
                    : ''
            );
            $ed.find('#tsb-ed-theme-list').html(res.html);
        };

        const renderBgPreview = () => {
            const $box = $ed.find('#tsb-ed-bg-preview');
            if (selectedBgValue) {
                const thumb = getBgThumbUrl(selectedBgValue);
                const full = getBgFullUrl(selectedBgValue);
                const shortName = selectedBgValue.split('/').pop() || selectedBgValue;
                $box.html(`
                    <img class="tsb-bg-mini-thumb" src="${escapeHtml(thumb)}" data-fallback="${escapeHtml(full)}" alt="${escapeHtml(shortName)}" onerror="if(this.dataset.fallback && !this.dataset.retried){this.dataset.retried='1';this.src=this.dataset.fallback;}">
                    <span style="flex:1; min-width:100px; font-size:12.5px; word-break:break-all;">${escapeHtml(shortName)}</span>
                    <button type="button" class="tsb-btn-primary tsb-btn-sm" id="tsb-ed-pick-bg-btn"><i class="fa-solid fa-images"></i> 换图</button>
                    <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-ed-clear-bg-btn">清除</button>
                `);
            } else {
                $box.html(`
                    <span class="tsb-hint" style="flex:1;">未选择背景</span>
                    <button type="button" class="tsb-btn-primary tsb-btn-sm" id="tsb-ed-pick-bg-btn"><i class="fa-solid fa-images"></i> 选图</button>
                `);
            }
        };

        renderThemeList('');
        renderBgPreview();
        updateConflictTip();

        $ed.on('click', '[data-smode]', function () {
            selectedScriptMode = String($(this).data('smode'));
            $ed.find('[data-smode]').removeClass('active');
            $(this).addClass('active');
            updateConflictTip();
        });

        $ed.on('click', '#tsb-ed-switch-single', () => {
            selectedScriptMode = 'single';
            $ed.find('[data-smode]').removeClass('active');
            $ed.find('[data-smode="single"]').addClass('active');
            updateConflictTip();
        });

        $ed.on('change', '.tsb-ed-script-cb', updateConflictTip);
        $ed.on('input', '.tsb-ed-script-url-input', function () {
            draftScriptUrls.set(String($(this).data('script-id')), String($(this).val() || ''));
        });

        $ed.on('click', '.tsb-sg-head', function () {
            const $g = $(this).closest('.tsb-sg-group');
            const name = String($g.data('sg-name') || '');
            if ($g.hasClass('is-collapsed')) {
                expandedSgSet.add(name);
                $g.removeClass('is-collapsed');
                $(this).find('.fa-chevron-right').removeClass('fa-chevron-right').addClass('fa-chevron-down');
            } else {
                expandedSgSet.delete(name);
                $g.addClass('is-collapsed');
                $(this).find('.fa-chevron-down').removeClass('fa-chevron-down').addClass('fa-chevron-right');
            }
        });

        $ed.on('change', '.tsb-ed-theme-radio', function () {
            selectedThemeValue = this.value;
            $ed.find('#tsb-ed-theme-list .tsb-check-item').removeClass('is-selected');
            $(this).closest('.tsb-check-item').addClass('is-selected');
            $ed.find('#tsb-ed-theme-preview').text(selectedThemeValue);
        });

        $ed.find('#tsb-ed-theme-filter').on('input', function () {
            renderThemeList(String($(this).val() || ''));
        });

        $ed.on('click', '#tsb-ed-pick-bg-btn', () => {
            openVisualBgPicker(selectedBgValue, (picked) => {
                selectedBgValue = picked;
                renderBgPreview();
            });
        });

        $ed.on('click', '#tsb-ed-clear-bg-btn', () => {
            selectedBgValue = '';
            renderBgPreview();
        });

        const bindFilter = (inputSel, listSel) => {
            $ed.find(inputSel).on('input', function () {
                const q = String($(this).val() || '').trim().toLowerCase();
                $ed.find(`${listSel} .tsb-check-item`).each(function () {
                    const text = String($(this).data('search') || '');
                    $(this).toggle(!q || text.includes(q));
                });
            });
        };

        bindFilter('#tsb-ed-script-filter', '#tsb-ed-script-list');
        bindFilter('#tsb-ed-char-filter', '#tsb-ed-char-list');

        $ed.find('#tsb-ed-cancel').on('click', () => {
            modalState.editingBindingId = null;
            renderBindingEditorSlot();
        });

        $ed.find('#tsb-ed-save').on('click', () => {
            const theme = selectedThemeValue.trim();
            if (!theme) { notify('请选择底主题', 'warning'); return; }
            const name = String($ed.find('#tsb-ed-name').val() || '').trim();
            const scriptIds = $ed.find('.tsb-ed-script-cb:checked').toArray().map(el => el.value);
            const background = selectedBgValue;
            const characters = $ed.find('.tsb-ed-char-cb:checked').toArray().map(el => el.value);
            const sourceUrl = String($ed.find('#tsb-ed-source-url').val() || '').trim();
            const note = String($ed.find('#tsb-ed-note').val() || '').trim();

            if (modalState.editingBindingId === 'NEW') {
                const newObj = {
                    id: uuid(),
                    name,
                    theme,
                    scriptMode: selectedScriptMode,
                    preferredScriptId: scriptIds[0] || '',
                    scriptIds,
                    background,
                    characters,
                    sourceUrl,
                    note,
                };
                settings.bindings.unshift(newObj);
                notify(`已新建「${getBindingDisplayName(newObj)}」`, 'success');
            } else {
                const existing = settings.bindings.find(b => b.id === modalState.editingBindingId);
                if (existing) {
                    existing.name = name;
                    existing.theme = theme;
                    existing.scriptMode = selectedScriptMode;
                    existing.scriptIds = scriptIds;
                    if (!scriptIds.includes(existing.preferredScriptId)) {
                        existing.preferredScriptId = scriptIds[0] || '';
                    }
                    existing.background = background;
                    existing.characters = characters;
                    existing.sourceUrl = sourceUrl;
                    existing.note = note;
                    notify(`已保存「${getBindingDisplayName(existing)}」`, 'success');
                }
            }

            // 保存各勾选脚本的独立原帖链接
            $ed.find('.tsb-ed-script-url-input').each(function () {
                const sid = String($(this).data('script-id'));
                const isFolder = $(this).data('is-folder') === 1 || $(this).data('is-folder') === '1';
                setItemSourceUrl(sid, String($(this).val() || ''), isFolder);
            });

            saveSettings();
            modalState.editingBindingId = null;
            renderBindingEditorSlot();
            renderBindingsListOnly();
        });
    }

    // ==================== Tab 2: 脚本分组 ====================

    function renderGroupsTab($body) {
        if (!isTavernHelperReady()) {
            $body.html(`<div class="tsb-empty">未检测到酒馆助手 (JS-Slash-Runner)</div>`);
            return;
        }

        const settings = getSettings();
        const target = modalState.groupTarget;

        $body.html(`
            <div class="tsb-toolbar">
                <select class="tsb-select" id="tsb-grp-target" style="padding:6px 10px;">
                    <option value="global" ${target === 'global' ? 'selected' : ''}>全局脚本</option>
                    <option value="character" ${target === 'character' ? 'selected' : ''}>角色脚本</option>
                    <option value="preset" ${target === 'preset' ? 'selected' : ''}>预设脚本</option>
                </select>
                <div class="tsb-search-wrap">
                    <i class="fa-solid fa-magnifying-glass"></i>
                    <input type="text" class="tsb-input" id="tsb-grp-search" value="${escapeHtml(modalState.groupSearch)}" placeholder="搜脚本名或说明…">
                </div>
                <select class="tsb-select" id="tsb-grp-filter" style="padding:6px 10px; font-size:12px;">
                    <option value="all" ${modalState.groupFilter === 'all' ? 'selected' : ''}>全部</option>
                    <option value="enabled" ${modalState.groupFilter === 'enabled' ? 'selected' : ''}>已启用</option>
                    <option value="ungrouped" ${modalState.groupFilter === 'ungrouped' ? 'selected' : ''}>未分组</option>
                </select>
                <select class="tsb-select" id="tsb-grp-sort" style="padding:6px 10px; font-size:12px;">
                    <option value="original" ${settings.groupSort === 'original' ? 'selected' : ''}>原顺序</option>
                    <option value="name_asc" ${settings.groupSort === 'name_asc' ? 'selected' : ''}>首字母 A→Z</option>
                    <option value="name_desc" ${settings.groupSort === 'name_desc' ? 'selected' : ''}>首字母 Z→A</option>
                    <option value="time_desc" ${settings.groupSort === 'time_desc' ? 'selected' : ''}>导入 新→旧</option>
                    <option value="time_asc" ${settings.groupSort === 'time_asc' ? 'selected' : ''}>导入 旧→新</option>
                    <option value="enabled_first" ${settings.groupSort === 'enabled_first' ? 'selected' : ''}>已启用优先</option>
                    <option value="bound_first" ${settings.groupSort === 'bound_first' ? 'selected' : ''}>已绑美化优先</option>
                </select>
            </div>

            <div class="tsb-toolbar">
                <button type="button" class="tsb-btn-primary tsb-btn-sm" id="tsb-smart-group-btn">
                    <i class="fa-solid fa-wand-magic-sparkles"></i> 智能整理
                </button>
                <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-pack-default-btn">
                    <i class="fa-solid fa-box-archive"></i> 收纳未分组
                </button>
                <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-new-folder-btn">
                    <i class="fa-solid fa-folder-plus"></i> 新建分组
                </button>
                <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-toggle-batch-btn">
                    <i class="fa-solid fa-list-check"></i> ${modalState.batchMode ? '退出批量' : '批量整理'}
                </button>
                ${target === 'global' ? `
                    <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-auto-group-btn">
                        <i class="fa-solid fa-brush"></i> 按美化归组
                    </button>
                ` : ''}
                <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-sync-sort-native-btn">
                    <i class="fa-solid fa-arrow-down-a-z"></i> 同步排序
                </button>
            </div>

            <div id="tsb-groups-list"></div>
        `);

        $('#tsb-footer-status').text('📌 固定防覆盖');

        renderGroupsListOnly();

        $body.find('#tsb-grp-target').on('change', function () {
            modalState.groupTarget = String($(this).val());
            modalState.selectedScriptIds.clear();
            renderGroupsTab($body);
        });

        $body.find('#tsb-grp-search').on('input', function () {
            const val = String($(this).val() || '');
            clearTimeout(searchDebounceTimer);
            searchDebounceTimer = setTimeout(() => {
                modalState.groupSearch = val;
                renderGroupsListOnly();
            }, 150);
        });

        $body.find('#tsb-grp-filter').on('change', function () {
            modalState.groupFilter = String($(this).val());
            renderGroupsListOnly();
        });

        $body.find('#tsb-grp-sort').on('change', function () {
            settings.groupSort = String($(this).val());
            saveSettings();
            renderGroupsListOnly();
        });

        $body.find('#tsb-smart-group-btn').on('click', () => { if (smartAutoGroupScripts(target)) renderGroupsListOnly(); });
        $body.find('#tsb-pack-default-btn').on('click', () => { if (packUngroupedIntoDefaultFolder(target, { silent: false })) renderGroupsListOnly(); });
        $body.find('#tsb-sync-sort-native-btn').on('click', () => {
            const mode = settings.groupSort || 'original';
            if (mode === 'original') { notify('请先选择排序方式', 'warning'); return; }
            if (applySortToNativeTrees(target, mode)) {
                notify('已同步排序到酒馆助手', 'success');
                renderGroupsListOnly();
            }
        });
        $body.find('#tsb-new-folder-btn').on('click', () => {
            const name = prompt('新分组名称：');
            if (!name || !name.trim()) return;
            const fCount = getScriptTreesSafe(target, true).filter(x => x.type === 'folder').length;
            if (createFolder(target, name.trim(), FOLDER_COLORS[fCount % FOLDER_COLORS.length])) {
                notify(`已创建「${name.trim()}」`, 'success');
                renderGroupsListOnly();
            }
        });
        $body.find('#tsb-toggle-batch-btn').on('click', function () {
            modalState.batchMode = !modalState.batchMode;
            if (!modalState.batchMode) modalState.selectedScriptIds.clear();
            $(this).html(`<i class="fa-solid fa-list-check"></i> ${modalState.batchMode ? '退出批量' : '批量整理'}`);
            renderGroupsListOnly();
        });
        $body.find('#tsb-auto-group-btn').on('click', () => { autoGroupByThemeBindings(); renderGroupsListOnly(); });

        $body.find('#tsb-groups-list')
            .on('click', '.tsb-folder-toggle-collapse', function () {
                const fid = String($(this).data('folder-id'));
                if (modalState.expandedFolders.has(fid)) modalState.expandedFolders.delete(fid);
                else modalState.expandedFolders.add(fid);
                renderGroupsListOnly();
            })
            .on('click', '.tsb-pin-btn', function (e) {
                e.stopPropagation();
                const sid = String($(this).data('id'));
                const nowPinned = !isScriptPinned(sid);
                setScriptsPinned([sid], nowPinned);
                notify(nowPinned ? '已固定' : '已取消固定', 'info');
                renderGroupsListOnly();
            })
            .on('click', '.tsb-quickbind-btn', function (e) {
                e.stopPropagation();
                openQuickBindDialog(
                    String($(this).data('id')),
                    String($(this).data('name') || '未命名'),
                    $(this).data('is-folder') === 1 || $(this).data('is-folder') === '1'
                );
            })
            .on('click', '.tsb-folder-link-btn', function (e) {
                e.stopPropagation();
                const fid = String($(this).data('folder-id'));
                const curUrl = settings.folderMeta[fid]?.sourceUrl || '';
                const choice = prompt('原帖链接（留空清除）：', curUrl);
                if (choice === null) return;
                const trimmed = choice.trim();
                if (trimmed) settings.folderMeta[fid] = { ...(settings.folderMeta[fid] || {}), sourceUrl: trimmed };
                else delete settings.folderMeta[fid];
                saveSettings();
                renderGroupsListOnly();
            })
            .on('click', '.tsb-open-folder-url-btn', function (e) {
                e.stopPropagation();
                openSourceLink($(this).data('url'));
            })
            .on('click', '.tsb-script-link-btn', function (e) {
                e.stopPropagation();
                const sid = String($(this).data('script-id'));
                const curUrl = getItemSourceUrl(sid);
                const choice = prompt('该脚本的原帖链接（留空清除）：', curUrl);
                if (choice === null) return;
                setItemSourceUrl(sid, choice, false);
                saveSettings();
                renderGroupsListOnly();
            })
            .on('click', '.tsb-rename-folder-btn', function (e) {
                e.stopPropagation();
                const fid = String($(this).data('folder-id'));
                const f = getScriptTreesSafe(target, true).find(x => x.type === 'folder' && x.id === fid);
                if (!f) return;
                const newName = prompt('分组名称：', f.name || '');
                if (newName === null) return;
                const nextColor = FOLDER_COLORS[(FOLDER_COLORS.indexOf(f.color) + 1) % FOLDER_COLORS.length];
                const changeColor = confirm('是否顺便切换分组标记颜色？');
                if (renameFolder(target, fid, newName, changeColor ? nextColor : f.color)) renderGroupsListOnly();
            })
            .on('click', '.tsb-dissolve-folder-btn', function (e) {
                e.stopPropagation();
                const fid = String($(this).data('folder-id'));
                const f = getScriptTreesSafe(target, true).find(x => x.type === 'folder' && x.id === fid);
                if (!f) return;
                if (!confirm(`确定解散分组「${f.name}」吗？（脚本不会被删除）`)) return;
                if (dissolveFolder(target, fid)) {
                    notify(`已解散「${f.name}」`, 'info');
                    renderGroupsListOnly();
                }
            })
            .on('change', '.tsb-toggle-item', function () {
                toggleItemEnabled(target, String($(this).data('id')), $(this).is(':checked'));
                renderGroupsListOnly();
            })
            .on('change', '.tsb-move-single', function () {
                if (moveScriptsToFolder(target, [String($(this).data('script-id'))], String($(this).val()), { markPinned: true })) {
                    renderGroupsListOnly();
                }
            })
            .on('change', '.tsb-batch-cb', function () {
                if (this.checked) modalState.selectedScriptIds.add(this.value);
                else modalState.selectedScriptIds.delete(this.value);
                $('#tsb-batch-count').text(modalState.selectedScriptIds.size);
            })
            .on('click', '#tsb-batch-move-btn', () => {
                if (modalState.selectedScriptIds.size === 0) { notify('请先勾选脚本', 'warning'); return; }
                if (moveScriptsToFolder(target, Array.from(modalState.selectedScriptIds), String($('#tsb-batch-dest').val()), { markPinned: true })) {
                    notify(`已移入 ${modalState.selectedScriptIds.size} 个脚本`, 'success');
                    modalState.selectedScriptIds.clear();
                    renderGroupsListOnly();
                }
            })
            .on('click', '#tsb-batch-new-folder-btn', () => {
                if (modalState.selectedScriptIds.size === 0) { notify('请先勾选脚本', 'warning'); return; }
                const name = prompt('新分组名称：');
                if (!name || !name.trim()) return;
                const fCount = getScriptTreesSafe(target, true).filter(x => x.type === 'folder').length;
                if (createFolder(target, name.trim(), FOLDER_COLORS[fCount % FOLDER_COLORS.length], Array.from(modalState.selectedScriptIds))) {
                    notify(`已创建「${name.trim()}」`, 'success');
                    modalState.selectedScriptIds.clear();
                    renderGroupsListOnly();
                }
            })
            .on('click', '#tsb-batch-on-btn', () => {
                if (modalState.selectedScriptIds.size === 0) return;
                batchToggleScripts(target, Array.from(modalState.selectedScriptIds), true);
                renderGroupsListOnly();
            })
            .on('click', '#tsb-batch-off-btn', () => {
                if (modalState.selectedScriptIds.size === 0) return;
                batchToggleScripts(target, Array.from(modalState.selectedScriptIds), false);
                renderGroupsListOnly();
            });
    }

    function renderGroupsListOnly() {
        const $list = $('#tsb-groups-list');
        if (!$list.length) return;

        const settings = getSettings();
        const target = modalState.groupTarget;
        const trees = getScriptTreesSafe(target, true);
        const scriptToBindings = target === 'global' ? buildScriptToBindingsMap(settings.bindings) : null;
        const pinnedSet = new Set(settings.pinnedScriptIds || []);

        const folders = trees.filter(x => x.type === 'folder');
        const rootScripts = trees.filter(x => x.type !== 'folder');
        const q = modalState.groupSearch.trim().toLowerCase();
        const sortMode = settings.groupSort || 'original';

        const getBindingLabelsFor = (id, parentId = null) => {
            if (!scriptToBindings) return [];
            const set = new Set((scriptToBindings.get(id) || []).map(x => x.label));
            if (parentId) {
                for (const x of (scriptToBindings.get(parentId) || [])) set.add(x.label);
            }
            return Array.from(set);
        };

        const matchScript = (s) => {
            if (modalState.groupFilter === 'enabled' && !s.enabled) return false;
            if (!q) return true;
            return (s.name || '').toLowerCase().includes(q) || (s.info || '').toLowerCase().includes(q);
        };

        const folderSelectOptions = (currentFolderId) => {
            let opts = `<option value="__ROOT__" ${!currentFolderId ? 'selected' : ''}>未分组</option>`;
            for (const f of folders) {
                opts += `<option value="${escapeHtml(f.id)}" ${f.id === currentFolderId ? 'selected' : ''}>📁 ${escapeHtml(f.name || '未命名')}</option>`;
            }
            return opts;
        };

        const renderScriptRow = (s, parentFolderId = null) => {
            const labels = target === 'global' ? getBindingLabelsFor(s.id, parentFolderId) : [];
            const themeBadges = labels.map(t =>
                `<span class="tsb-badge tsb-badge-accent"><i class="fa-solid fa-palette"></i> ${escapeHtml(t)}</span>`
            ).join('');
            const checked = modalState.selectedScriptIds.has(s.id) ? 'checked' : '';
            const shortInfo = (s.info || '').replace(/<[^>]+>/g, '').trim();
            const pinned = pinnedSet.has(s.id);

            return `
                <div class="tsb-script-row">
                    <div class="tsb-script-main">
                        ${modalState.batchMode ? `<input type="checkbox" class="tsb-batch-cb" value="${escapeHtml(s.id)}" ${checked}>` : ''}
                        <div class="tsb-script-meta">
                            <div class="tsb-script-name">
                                <span>${escapeHtml(s.name || '未命名脚本')}</span>
                                ${themeBadges}
                            </div>
                            ${shortInfo ? `<div class="tsb-script-desc" title="${escapeHtml(shortInfo)}">${escapeHtml(shortInfo)}</div>` : ''}
                        </div>
                    </div>
                    <div class="tsb-script-ctrl">
                        ${getItemSourceUrl(s.id) ? `
                            <button type="button" class="tsb-btn tsb-btn-link tsb-btn-sm tsb-open-folder-url-btn" data-url="${escapeHtml(getItemSourceUrl(s.id))}">
                                <i class="fa-solid fa-arrow-up-right-from-square"></i> 原帖
                            </button>
                        ` : ''}
                        <button type="button" class="tsb-btn tsb-btn-icon tsb-script-link-btn" data-script-id="${escapeHtml(s.id)}" title="原帖链接">
                            <i class="fa-solid fa-link"></i>
                        </button>
                        <button type="button" class="tsb-btn tsb-btn-icon tsb-btn-pin tsb-pin-btn ${pinned ? 'is-pinned' : ''}" data-id="${escapeHtml(s.id)}" title="${pinned ? '已固定' : '固定'}">
                            <i class="fa-solid fa-thumbtack"></i>
                        </button>
                        ${target === 'global' ? `
                            <button type="button" class="tsb-btn tsb-btn-sm tsb-quickbind-btn" data-id="${escapeHtml(s.id)}" data-name="${escapeHtml(s.name || '未命名')}" data-is-folder="0">
                                <i class="fa-solid fa-palette"></i> 绑美化
                            </button>
                        ` : ''}
                        <select class="tsb-select tsb-move-single" data-script-id="${escapeHtml(s.id)}" style="padding:4px 8px; font-size:12px; max-width:110px;">
                            ${folderSelectOptions(parentFolderId)}
                        </select>
                        <label class="tsb-switch">
                            <input type="checkbox" class="tsb-toggle-item" data-id="${escapeHtml(s.id)}" ${s.enabled ? 'checked' : ''}>
                            <span class="tsb-slider"></span>
                        </label>
                    </div>
                </div>
            `;
        };

        let html = '';

        if (modalState.groupFilter !== 'ungrouped') {
            const sortedFolders = sortScriptItems(folders, sortMode, { scriptToBindings });
            for (const f of sortedFolders) {
                const folderNameMatches = q && (f.name || '').toLowerCase().includes(q);
                const visibleScripts = sortScriptItems(
                    (f.scripts || []).filter(s => folderNameMatches || matchScript(s)),
                    sortMode,
                    { scriptToBindings, parentId: f.id }
                );
                if (q && !folderNameMatches && visibleScripts.length === 0) continue;
                if (modalState.groupFilter === 'enabled' && !f.enabled && visibleScripts.length === 0) continue;

                const isCollapsed = !q && !modalState.expandedFolders.has(f.id);
                const enabledSubCount = (f.scripts || []).filter(s => s.enabled).length;
                const folderUrl = settings.folderMeta[f.id]?.sourceUrl || '';
                const folderLabels = target === 'global' ? (scriptToBindings.get(f.id) || []).map(x => x.label) : [];

                html += `
                    <div class="tsb-folder-block" data-folder-id="${escapeHtml(f.id)}">
                        <div class="tsb-folder-head">
                            <div class="tsb-folder-left tsb-folder-toggle-collapse" data-folder-id="${escapeHtml(f.id)}">
                                <i class="fa-solid ${isCollapsed ? 'fa-chevron-right' : 'fa-chevron-down'}" style="font-size:11px; opacity:0.65;"></i>
                                <span class="tsb-folder-color-dot" style="background:${escapeHtml(f.color || '#7c9eff')};"></span>
                                <span class="tsb-folder-name">${escapeHtml(f.name || '未命名分组')}</span>
                                <span class="tsb-badge tsb-badge-muted">${enabledSubCount}/${(f.scripts || []).length}</span>
                                ${folderLabels.map(t => `<span class="tsb-badge tsb-badge-accent"><i class="fa-solid fa-palette"></i> ${escapeHtml(t)}</span>`).join('')}
                            </div>
                            <div class="tsb-folder-actions">
                                ${folderUrl ? `
                                    <button type="button" class="tsb-btn tsb-btn-link tsb-btn-sm tsb-open-folder-url-btn" data-url="${escapeHtml(folderUrl)}">
                                        <i class="fa-solid fa-arrow-up-right-from-square"></i> 原帖
                                    </button>
                                ` : ''}
                                <button type="button" class="tsb-btn tsb-btn-icon tsb-folder-link-btn" data-folder-id="${escapeHtml(f.id)}" title="原帖链接">
                                    <i class="fa-solid fa-link"></i>
                                </button>
                                ${target === 'global' ? `
                                    <button type="button" class="tsb-btn tsb-btn-sm tsb-quickbind-btn" data-id="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name || '未命名分组')}" data-is-folder="1">
                                        <i class="fa-solid fa-palette"></i> 绑美化
                                    </button>
                                ` : ''}
                                <button type="button" class="tsb-btn tsb-btn-icon tsb-rename-folder-btn" data-folder-id="${escapeHtml(f.id)}" title="重命名">
                                    <i class="fa-solid fa-pen"></i>
                                </button>
                                <button type="button" class="tsb-btn tsb-btn-danger tsb-btn-icon tsb-dissolve-folder-btn" data-folder-id="${escapeHtml(f.id)}" title="解散分组">
                                    <i class="fa-solid fa-folder-minus"></i>
                                </button>
                                <label class="tsb-switch">
                                    <input type="checkbox" class="tsb-toggle-item" data-id="${escapeHtml(f.id)}" ${f.enabled ? 'checked' : ''}>
                                    <span class="tsb-slider"></span>
                                </label>
                            </div>
                        </div>
                        ${isCollapsed ? '' : `
                            <div class="tsb-folder-body">
                                ${visibleScripts.length > 0
                                    ? visibleScripts.map(s => renderScriptRow(s, f.id)).join('')
                                    : '<div class="tsb-hint" style="padding:8px 6px;">暂无匹配脚本</div>'}
                            </div>
                        `}
                    </div>
                `;
            }
        }

        const visibleRoot = sortScriptItems(rootScripts.filter(matchScript), sortMode, { scriptToBindings });
        if (visibleRoot.length > 0 || modalState.groupFilter === 'ungrouped') {
            const rootCollapsed = !q && modalState.groupFilter !== 'ungrouped' && !modalState.expandedFolders.has('__ROOT_GROUP__');
            html += `
                <div class="tsb-folder-block">
                    <div class="tsb-folder-head">
                        <div class="tsb-folder-left tsb-folder-toggle-collapse" data-folder-id="__ROOT_GROUP__">
                            <i class="fa-solid ${rootCollapsed ? 'fa-chevron-right' : 'fa-chevron-down'}" style="font-size:11px; opacity:0.65;"></i>
                            <i class="fa-solid fa-inbox" style="opacity:0.7;"></i>
                            <span class="tsb-folder-name">未分组脚本</span>
                            <span class="tsb-badge tsb-badge-muted">${visibleRoot.length}</span>
                        </div>
                    </div>
                    ${rootCollapsed ? '' : `
                        <div class="tsb-folder-body">
                            ${visibleRoot.length > 0
                                ? visibleRoot.map(s => renderScriptRow(s, null)).join('')
                                : '<div class="tsb-hint" style="padding:8px 6px;">暂无未分组脚本</div>'}
                        </div>
                    `}
                </div>
            `;
        }

        if (modalState.batchMode) {
            html += `
                <div class="tsb-batch-bar">
                    <span>已选 <strong id="tsb-batch-count">${modalState.selectedScriptIds.size}</strong> 个</span>
                    <div class="tsb-inline-row" style="gap:5px;">
                        <select class="tsb-select" id="tsb-batch-dest" style="font-size:12px; padding:4px 8px;">
                            ${folderSelectOptions(null)}
                        </select>
                        <button type="button" class="tsb-btn-primary tsb-btn-sm" id="tsb-batch-move-btn">移入</button>
                        <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-batch-new-folder-btn">新建组</button>
                        <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-batch-on-btn">全开</button>
                        <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-batch-off-btn">全关</button>
                    </div>
                </div>
            `;
        }

        $list.html(html);
    }

    // ==================== Tab 3: 联动设置 ====================

    function renderSettingsTab($body) {
        const s = getSettings();

        $body.html(`
            <div class="tsb-setting-row">
                <div>
                    <strong>启用自动联动</strong>
                    <div class="tsb-hint">总开关，关闭后切换主题或角色不触发联动</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-enabled" ${s.enabled ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>独占美化脚本（推荐）</strong>
                    <div class="tsb-hint">切换方案或主题时自动关闭其他方案的专属脚本，防止打架</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-exclusive" ${s.exclusiveScripts ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>未分组脚本收进「📦 默认分组」</strong>
                    <div class="tsb-hint">自动将散落脚本收进折叠的默认分组</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-pack-default" ${s.packUngroupedToDefault ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>联动「嘎嘎资源分组」</strong>
                    <div class="tsb-hint">选底主题时同步显示嘎嘎资源分组目录</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-link-sg" ${s.linkSmartGroups ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>在酒馆助手页面显示快捷条</strong>
                    <div class="tsb-hint">在酒馆助手脚本库上方显示排序与分组工具条</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-show-th" ${s.showInTavernHelper ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>智能整理最小成组数</strong>
                    <div class="tsb-hint">同特征脚本达到该数量时自动建组</div>
                </div>
                <select class="tsb-select" id="tsb-set-min-group" style="width:76px; padding:5px 8px;">
                    ${[2, 3, 4, 5].map(n => `<option value="${n}" ${Number(s.minGroupSize) === n ? 'selected' : ''}>${n} 个</option>`).join('')}
                </select>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>切换角色时自动套用绑定方案</strong>
                    <div class="tsb-hint">切到已绑定角色卡时自动切换对应方案</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-autochar" ${s.autoSwitchOnChar ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>切换背景时锁定为当前聊天背景</strong>
                    <div class="tsb-hint">覆盖当前聊天锁定的专属背景</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-lockbg" ${s.lockBgOnChat ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>显示切换提示 (Toast)</strong>
                    <div class="tsb-hint">自动切换脚本时在角落弹出提示</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-toast" ${s.showToast ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>配置备份 (JSON)</strong>
                    <div class="tsb-hint">导入或导出方案配置</div>
                </div>
                <div class="tsb-inline-row" style="gap:6px;">
                    <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-export-cfg-btn"><i class="fa-solid fa-download"></i> 导出</button>
                    <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-import-cfg-btn"><i class="fa-solid fa-upload"></i> 导入</button>
                </div>
            </div>
        `);

        $('#tsb-footer-status').text('v1.6.1');

        $body.find('#tsb-set-enabled').on('change', function () { s.enabled = $(this).is(':checked'); saveSettings(); });
        $body.find('#tsb-set-pack-default').on('change', function () {
            s.packUngroupedToDefault = $(this).is(':checked');
            saveSettings();
            if (s.packUngroupedToDefault) packUngroupedIntoDefaultFolder('global', { silent: false });
        });
        $body.find('#tsb-set-link-sg').on('change', function () { s.linkSmartGroups = $(this).is(':checked'); saveSettings(); });
        $body.find('#tsb-set-show-th').on('change', function () {
            s.showInTavernHelper = $(this).is(':checked');
            saveSettings();
            if (s.showInTavernHelper) injectTavernHelperBars();
            else removeTavernHelperInjectedBars();
        });
        $body.find('#tsb-set-min-group').on('change', function () { s.minGroupSize = Number($(this).val()) || 2; saveSettings(); });
        $body.find('#tsb-set-exclusive').on('change', function () { s.exclusiveScripts = $(this).is(':checked'); saveSettings(); });
        $body.find('#tsb-set-autochar').on('change', function () { s.autoSwitchOnChar = $(this).is(':checked'); saveSettings(); });
        $body.find('#tsb-set-lockbg').on('change', function () { s.lockBgOnChat = $(this).is(':checked'); saveSettings(); });
        $body.find('#tsb-set-toast').on('change', function () { s.showToast = $(this).is(':checked'); saveSettings(); });
        $body.find('#tsb-export-cfg-btn').on('click', exportConfigJson);
        $body.find('#tsb-import-cfg-btn').on('click', importConfigJson);
    }

    // ==================== 扩展面板入口 & 魔棒快捷按钮 ====================

    function mountExtensionSettingsUI() {
        if ($('#tsb_settings_root').length) return;
        const container = $('#extensions_settings2').length ? $('#extensions_settings2') : $('#extensions_settings');
        if (!container.length) return;

        const mode = detectThemeMode();
        container.append(`
            <div id="tsb_settings_root" class="extension_container" data-tsb-mode="${mode}">
                <div class="inline-drawer">
                    <div class="inline-drawer-toggle inline-drawer-header">
                        <b>🎨 主题脚本管家 (Theme & Script Binder)</b>
                        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                    </div>
                    <div class="inline-drawer-content" id="tsb_drawer_content">
                        <div class="tsb-inline-card">
                            <div class="tsb-hint">
                                美化主题与酒馆助手脚本一键联动，支持脚本分组整理。
                            </div>
                            <div class="tsb-inline-row">
                                <button type="button" class="tsb-btn-primary" id="tsb-open-bindings-btn">
                                    <i class="fa-solid fa-link"></i> 管理美化方案
                                </button>
                                <button type="button" class="tsb-btn" id="tsb-open-groups-btn">
                                    <i class="fa-solid fa-folder-tree"></i> 整理脚本分组
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        `);

        $('#tsb-open-bindings-btn').on('click', () => openModal('bindings'));
        $('#tsb-open-groups-btn').on('click', () => openModal('groups'));
    }

    function mountWandButton() {
        if ($('#tsb_wand_btn').length) return;
        const $wandMenu = $('#extensionsMenu');
        if (!$wandMenu.length) return;

        const $btn = $(`
            <div id="tsb_wand_btn" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
                <i class="fa-solid fa-palette"></i>
                <span>主题脚本管家</span>
            </div>
        `);
        $btn.on('click', () => {
            $('#extensionsMenu').hide();
            openModal('bindings');
        });
        $wandMenu.append($btn);
    }

    // ==================== 初始化 ====================

    let initialized = false;
    function init() {
        if (initialized) return;
        initialized = true;

        getSettings();
        mountExtensionSettingsUI();
        mountWandButton();

        if (isTavernHelperReady()) {
            getScriptTreesSafe('global', false);
        }

        lastKnownTheme = getCurrentTheme();
        ensureDirectThemeListener();
        $(document).off('change.tsb', '#themes').on('change.tsb', '#themes', onThemeDropdownChanged);

        $('#extensions_settings, #extensions_settings2')
            .off('click.tsb_th')
            .on('click.tsb_th', () => {
                syncThemeModeToElements();
                scheduleTavernHelperInject();
            });
        scheduleTavernHelperInject();

        const ctx = getCtx();
        if (ctx?.eventSource) {
            if (ctx?.eventTypes?.CHAT_CHANGED) {
                ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, onChatChanged);
            }
            if (ctx?.eventTypes?.SETTINGS_UPDATED) {
                ctx.eventSource.on(ctx.eventTypes.SETTINGS_UPDATED, onSettingsUpdatedCheckTheme);
            }
            if (ctx?.eventTypes?.APP_READY) {
                ctx.eventSource.once(ctx.eventTypes.APP_READY, () => {
                    lastKnownTheme = getCurrentTheme();
                    ensureDirectThemeListener();
                });
            }
        }

        console.log('[ThemeScriptBinder] 主题脚本管家 v1.6.1 已加载');
    }

    jQuery(() => {
        const ctx = getCtx();
        if (ctx?.eventSource && ctx?.eventTypes?.APP_READY) {
            ctx.eventSource.on(ctx.eventTypes.APP_READY, init);
        }
        setTimeout(init, 600);
    });
})();

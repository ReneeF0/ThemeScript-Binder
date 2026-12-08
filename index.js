(() => {
    'use strict';

    const EXT_NAME = 'theme_script_binder';
    const STORAGE_VERSION = 3;

    const DEFAULT_SETTINGS = {
        version: STORAGE_VERSION,
        enabled: true,
        exclusiveScripts: true,
        autoSwitchOnChar: true,
        lockBgOnChat: false,
        showToast: true,
        showInTavernHelper: true,      // 可选：是否在酒馆助手原生扩展页显示分组与排序条
        minGroupSize: 2,               // 智能整理最小成组数量
        bindingSort: 'current_first',  // 'current_first' | 'default' | 'name_asc' | 'name_desc' | 'scripts_desc'
        groupSort: 'original',         // 'original' | 'name_asc' | 'name_desc' | 'time_desc' | 'time_asc' | 'enabled_first' | 'bound_first'
        bindings: [],
        folderMeta: {},                // { [folderId]: { sourceUrl?: string } }
        pinnedScriptIds: [],           // 手动固定过的脚本 ID，智能整理不会覆盖它们
        scriptTimestamps: {},          // { [scriptId]: number } 记录导入/首次发现时间
    };

    const FOLDER_COLORS = [
        '#6ea8fe', '#e685b5', '#75b798', '#ffda6a',
        '#a370f7', '#fd7e14', '#6edff6', '#ea868f',
    ];

    // 中文拼音首字母 + 自然数字排序器（例如 v2 会排在 v10 前面）
    const zhCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

    let isApplying = false;
    let cachedBackgrounds = [];
    let bgFetchPromise = null;
    let runtimeCache = { trees: {} };
    let searchDebounceTimer = null;
    let thInjectTimer = null;

    let modalState = {
        isOpen: false,
        activeTab: 'bindings', // 'bindings' | 'groups' | 'settings'
        editingBindingId: null,
        bindingSearch: '',
        groupTarget: 'global', // 'global' | 'character' | 'preset'
        groupSearch: '',
        groupFilter: 'all',    // 'all' | 'enabled' | 'ungrouped'
        collapsedFolders: new Set(),
        selectedScriptIds: new Set(),
        batchMode: false,
    };

    // ==================== 基础工具 ====================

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
            if (s[k] === undefined) {
                s[k] = structuredClone(v);
            }
        }
        if (!Array.isArray(s.bindings)) s.bindings = [];
        if (!Array.isArray(s.pinnedScriptIds)) s.pinnedScriptIds = [];
        if (!s.folderMeta || typeof s.folderMeta !== 'object') s.folderMeta = {};
        if (!s.scriptTimestamps || typeof s.scriptTimestamps !== 'object') s.scriptTimestamps = {};
        return s;
    }

    function saveSettings() {
        const ctx = getCtx();
        if (ctx?.saveSettingsDebounced) {
            ctx.saveSettingsDebounced();
        }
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
        const action = confirm(`原帖链接：\n${clean}\n\n点「确定」直接打开链接\n点「取消」仅复制链接到剪贴板`);
        if (action) {
            window.open(clean, '_blank', 'noopener,noreferrer');
        } else if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(clean)
                .then(() => notify('原帖链接已复制到剪贴板', 'success'))
                .catch(() => prompt('请手动复制原帖链接：', clean));
        } else {
            prompt('请手动复制原帖链接：', clean);
        }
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

    /**
     * 同步记录脚本时间戳：
     * - 首次扫描已有脚本时，按酒馆助手原数组顺序（原导入先后顺序）打基准时间戳
     * - 后续新导入的脚本自动打上当前 Date.now() 时间戳
     */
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
                for (const sub of item.scripts) {
                    stamp(sub?.id);
                }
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
            notify('未检测到酒馆助手 (JS-Slash-Runner) 或尚未加载完成', 'warning');
            return false;
        }
        try {
            window.TavernHelper.replaceScriptTrees(trees, { type });
            invalidateTreesCache(type);
            return true;
        } catch (err) {
            console.error(`[ThemeScriptBinder] replaceScriptTrees(${type}) failed:`, err);
            notify('保存酒馆助手脚本失败，请查看控制台日志', 'error');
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
                    if (sub && sub.id) {
                        map.set(sub.id, { kind: 'script', item: sub, parent: item });
                    }
                }
            } else {
                map.set(item.id, { kind: 'script', item, parent: null });
            }
        }
        return map;
    }

    function buildScriptToThemesMap(bindings) {
        const map = new Map();
        for (const b of bindings) {
            if (!b?.theme || !Array.isArray(b.scriptIds)) continue;
            for (const id of b.scriptIds) {
                let arr = map.get(id);
                if (!arr) {
                    arr = [];
                    map.set(id, arr);
                }
                if (!arr.includes(b.theme)) arr.push(b.theme);
            }
        }
        return map;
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

    // ==================== 排序引擎（首字母 / 导入时间 / 状态 / 主题） ====================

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

    function sortScriptItems(arr, sortMode, { scriptToThemes = null, parentId = null } = {}) {
        if (!sortMode || sortMode === 'original') return arr;
        const s = getSettings();
        const tsMap = s.scriptTimestamps || {};
        const copy = arr.slice();

        const hasBoundTheme = (item) => {
            if (!scriptToThemes) return false;
            if ((scriptToThemes.get(item.id) || []).length > 0) return true;
            if (parentId && (scriptToThemes.get(parentId) || []).length > 0) return true;
            if (item.type === 'folder' && Array.isArray(item.scripts)) {
                return item.scripts.some(sub => (scriptToThemes.get(sub.id) || []).length > 0);
            }
            return false;
        };

        if (sortMode === 'name_asc') {
            copy.sort((a, b) => zhCollator.compare(a.name || '', b.name || ''));
        } else if (sortMode === 'name_desc') {
            copy.sort((a, b) => zhCollator.compare(b.name || '', a.name || ''));
        } else if (sortMode === 'time_desc') {
            copy.sort((a, b) => getItemTimestamp(b, tsMap) - getItemTimestamp(a, tsMap));
        } else if (sortMode === 'time_asc') {
            copy.sort((a, b) => getItemTimestamp(a, tsMap) - getItemTimestamp(b, tsMap));
        } else if (sortMode === 'enabled_first') {
            copy.sort((a, b) => {
                const diff = (b.enabled ? 1 : 0) - (a.enabled ? 1 : 0);
                return diff !== 0 ? diff : zhCollator.compare(a.name || '', b.name || '');
            });
        } else if (sortMode === 'bound_first') {
            copy.sort((a, b) => {
                const diff = (hasBoundTheme(b) ? 1 : 0) - (hasBoundTheme(a) ? 1 : 0);
                return diff !== 0 ? diff : zhCollator.compare(a.name || '', b.name || '');
            });
        }
        return copy;
    }

    /**
     * 直接将排序应用到酒馆助手原生数据中（文件夹置顶并按规则排，文件夹内脚本与未分组脚本也按规则排）
     */
    function applySortToNativeTrees(targetType, sortMode) {
        if (!sortMode || sortMode === 'original') return false;
        const settings = getSettings();
        const trees = getScriptTreesSafe(targetType, false);
        if (trees.length === 0) return false;

        const scriptToThemes = targetType === 'global' ? buildScriptToThemesMap(settings.bindings) : null;
        const folders = trees.filter(x => x.type === 'folder');
        const rootScripts = trees.filter(x => x.type !== 'folder');

        const sortedFolders = sortScriptItems(folders, sortMode, { scriptToThemes });
        for (const f of sortedFolders) {
            if (Array.isArray(f.scripts) && f.scripts.length > 1) {
                f.scripts = sortScriptItems(f.scripts, sortMode, { scriptToThemes, parentId: f.id });
            }
        }
        const sortedRoots = sortScriptItems(rootScripts, sortMode, { scriptToThemes });

        return replaceScriptTreesSafe([...sortedFolders, ...sortedRoots], targetType);
    }

    // ==================== 智能自动分组引擎（适配 SmartGroups 思路） ====================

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

    /**
     * 清理版本号、测试版、AB版后缀，提取核心基名
     */
    function stripVersionAndVariant(name) {
        let s = String(name || '').trim();
        // 移除末尾括号内的版本或变体标记，如 (v1.2), 【测试版】, [修复]
        s = s.replace(/[\s\-_]*[(\[【（](?:v?\d[\d.\-_a-z]*|beta|alpha|rc\d*|test|fix|mod|测试版?|正式版?|修复版?|改版?|[ab]版)[)\]】）]\s*$/gi, '');
        // 移除末尾的版本号或测试/AB版字样
        s = s.replace(/[\s\-_]+(?:v\.?\d+(?:\.\d+)*(?:[a-z]\d*)?|\d+\.\d+(?:\.\d+)?|beta\d*|alpha\d*|rc\d*|test|测试版?|正式版?|修复版?|[ab]版)\s*$/gi, '');
        return s.trim();
    }

    /**
     * 从脚本名提取显式分组特征（括号标签 / 分隔符前缀）
     */
    function extractExplicitGroupKey(name) {
        const raw = String(name || '').trim();
        if (!raw) return null;

        // 1. 开头括号标签：【美化】xxx、[状态栏]xxx、（工具）xxx、《xxx》yyy
        const bracketMatch = raw.match(/^[【\[（(《]([^】\]）)》]{1,16})[】\]）)》]\s*.+/);
        if (bracketMatch) {
            const tag = bracketMatch[1].trim();
            // 忽略纯版本号或纯数字标签如 [v1.2]
            if (tag && !/^v?\d+(\.\d+)*$/i.test(tag)) {
                return tag;
            }
        }

        // 2. 分隔符前缀：xxx - yyy, xxx_yyy, xxx｜yyy, xxx|yyy, xxx/yyy, xxx：yyy
        const sepMatch = raw.match(/^([^\s\-_|｜/：:]{2,14})(?:\s*[-_|｜/：:]\s*|\s+-\s+).+/);
        if (sepMatch) {
            const prefix = sepMatch[1].trim();
            if (prefix && !/^v?\d+(\.\d+)*$/i.test(prefix)) {
                return prefix;
            }
        }

        return null;
    }

    /**
     * 智能整理脚本：
     * - 跳过用户手动固定（pinned）的脚本，绝不覆盖手动排版
     * - 按 括号标签 -> 分隔符前缀 -> 版本/变体归一化基名 -> 共同前缀 识别分组
     * - 满足最小成组数量才自动建组
     */
    function smartAutoGroupScripts(targetType = 'global') {
        const settings = getSettings();
        const minSize = Math.max(2, Number(settings.minGroupSize) || 2);
        const pinnedSet = new Set(settings.pinnedScriptIds || []);
        const trees = getScriptTreesSafe(targetType, false);

        // 收集所有“未固定”的脚本作为候选，同时保留固定脚本的原位置
        const candidates = [];
        const existingFoldersByName = new Map();
        const keptTrees = [];

        for (const item of trees) {
            if (item.type === 'folder') {
                const pinnedSubs = [];
                for (const sub of (item.scripts || [])) {
                    if (pinnedSet.has(sub.id)) {
                        pinnedSubs.push(sub);
                    } else {
                        candidates.push({ script: sub, origFolderId: item.id });
                    }
                }
                item.scripts = pinnedSubs;
                existingFoldersByName.set(item.name, item);
                keptTrees.push(item);
            } else {
                if (pinnedSet.has(item.id)) {
                    keptTrees.push(item);
                } else {
                    candidates.push({ script: item, origFolderId: null });
                }
            }
        }

        if (candidates.length === 0) {
            notify('所有脚本都已手动固定，没有需要智能整理的条目～', 'info');
            return false;
        }

        // 第一轮：显式标签 / 分隔符前缀 / 版本归一化基名
        const bucketMap = new Map(); // groupName -> candidate[]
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
                if (base && base !== name && base.length >= 2) {
                    addToBucket(base, cand);
                } else {
                    leftover.push(cand);
                }
            }
        }

        // 第二轮：对剩余未命中的脚本尝试提取 2~6 字共同前缀（中文/英文词首）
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
            if (p && prefixCounts.get(p) >= minSize) {
                addToBucket(p, cand);
            } else {
                finalUngrouped.push(cand);
            }
        }

        // 过滤掉不足 minSize 的桶（但如果已有同名文件夹则直接归入）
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

        // 未成组的脚本放回顶层未分组（并清理变空的空文件夹）
        const cleanedTrees = keptTrees.filter(item => {
            if (item.type === 'folder') {
                return (item.scripts || []).length > 0;
            }
            return true;
        });

        for (const c of finalUngrouped) {
            cleanedTrees.push(c.script);
        }

        if (replaceScriptTreesSafe(cleanedTrees, targetType)) {
            const pinnedCount = pinnedSet.size;
            notify(
                `智能整理完成：已归组 ${groupedCount} 个脚本` +
                (pinnedCount > 0 ? `（已保护 ${pinnedCount} 个手动固定脚本）` : ''),
                'success'
            );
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
            if (val && !seen.has(val)) {
                seen.add(val);
                list.push(val);
            }
        });
        return list;
    }

    function getCurrentTheme() {
        const val = $('#themes').val();
        if (val) return String(val);
        const ctx = getCtx();
        return ctx?.powerUserSettings?.theme || '';
    }

    function getAllCharacters() {
        const ctx = getCtx();
        const chars = ctx?.characters || [];
        return chars
            .filter(c => c && c.avatar)
            .map(c => ({ avatar: c.avatar, name: c.name || c.avatar }))
            .sort((a, b) => zhCollator.compare(a.name, b.name));
    }

    function getCurrentCharacterAvatar() {
        const ctx = getCtx();
        if (!ctx || ctx.characterId === undefined || ctx.characterId === null) return '';
        const char = ctx.characters?.[ctx.characterId];
        return char?.avatar || '';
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
                    method: 'POST',
                    headers,
                    body: JSON.stringify({}),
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
                console.warn('[ThemeScriptBinder] fetch backgrounds failed, fallback to DOM:', err);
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

        if ($el.length) {
            $el.trigger('click');
            return;
        }

        const encoded = encodeURIComponent(bgFile);
        $('#bg1').css('background-image', `url("backgrounds/${encoded}")`);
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

    // ==================== 核心联动逻辑 ====================

    function getManagedScriptIdSet(bindings) {
        const managed = new Set();
        for (const b of bindings) {
            for (const id of (b.scriptIds || [])) managed.add(id);
        }
        return managed;
    }

    function applyScriptsAndBgForTheme(themeName, { applyBg = true, explicitBinding = null } = {}) {
        const settings = getSettings();
        if (!settings.enabled) return;

        const binding = explicitBinding || settings.bindings.find(b => b.theme === themeName);
        const targetIds = new Set(binding?.scriptIds || []);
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
            const extras = [];
            if (targetIds.size > 0) extras.push(`${targetIds.size} 个绑定脚本`);
            if (applyBg && binding.background) extras.push(`背景「${binding.background}」`);
            if (extras.length > 0) notify(`已联动主题「${themeName}」：${extras.join(' + ')}`, 'success');
        } else if (changedCount > 0) {
            notify(`已切换至「${themeName}」，自动关闭了 ${changedCount} 个其他主题专属脚本`, 'info');
        }
    }

    function applyFullBinding(binding) {
        if (!binding) return;
        isApplying = true;
        try {
            if (binding.theme) applyThemeByName(binding.theme);
            applyScriptsAndBgForTheme(binding.theme, { applyBg: true, explicitBinding: binding });
        } finally {
            setTimeout(() => { isApplying = false; }, 120);
        }
    }

    function onThemeDropdownChanged() {
        if (isApplying) return;
        const settings = getSettings();
        if (!settings.enabled) return;
        const themeName = getCurrentTheme();
        if (!themeName) return;

        isApplying = true;
        try {
            applyScriptsAndBgForTheme(themeName, { applyBg: true });
        } finally {
            setTimeout(() => { isApplying = false; }, 120);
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
        if (ok && markPinned) {
            setScriptsPinned(scriptIds, true);
        }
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
            notify('还没有创建任何主题捆绑规则哦', 'warning');
            return;
        }
        const trees = getScriptTreesSafe('global', false);
        const index = indexScriptTrees(trees);
        let movedTotal = 0;

        for (let i = 0; i < settings.bindings.length; i++) {
            const b = settings.bindings[i];
            if (!b.theme || !Array.isArray(b.scriptIds) || b.scriptIds.length === 0) continue;

            const scriptIdsToMove = b.scriptIds.filter(id => index.get(id)?.kind === 'script');
            if (scriptIdsToMove.length === 0) continue;

            const folderName = `🎨 ${b.theme}`;
            const curTrees = getScriptTreesSafe('global', false);
            let folder = curTrees.find(x => x.type === 'folder' && x.name === folderName);
            if (!folder) {
                folder = createFolder('global', folderName, FOLDER_COLORS[i % FOLDER_COLORS.length]);
            }
            if (folder && moveScriptsToFolder('global', scriptIdsToMove, folder.id, { markPinned: true })) {
                if (b.sourceUrl) {
                    settings.folderMeta[folder.id] = { ...(settings.folderMeta[folder.id] || {}), sourceUrl: b.sourceUrl };
                }
                movedTotal += scriptIdsToMove.length;
            }
        }

        if (movedTotal > 0) {
            saveSettings();
            notify(`已按主题自动整理 ${movedTotal} 个脚本到原生文件夹（已自动固定）！`, 'success');
        } else {
            notify('没有需要自动归类的绑定脚本', 'info');
        }
    }

    // ==================== 可选：酒馆助手原生页面注入分组与排序条 ====================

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

        // 酒馆助手脚本库容器属性：data-container-type="global" | "character" | "preset"
        const targets = ['global', 'character', 'preset'];
        for (const target of targets) {
            const $container = $(`.TH-custom-tailwind [data-container-type="${target}"]`).first();
            if (!$container.length) continue;

            const barId = `tsb-th-bar-${target}`;
            if ($(`#${barId}`).length) continue;

            const $bar = $(`
                <div class="tsb-th-inject-bar" id="${barId}" data-target="${target}">
                    <span class="tsb-th-label"><i class="fa-solid fa-palette"></i> 管家</span>
                    <select class="tsb-th-sort-select" title="选择后立即将当前脚本库按此方式排序">
                        <option value="">排序脚本...</option>
                        <option value="name_asc">首字母 A→Z</option>
                        <option value="name_desc">首字母 Z→A</option>
                        <option value="time_desc">导入时间 新→旧</option>
                        <option value="time_asc">导入时间 旧→新</option>
                        <option value="enabled_first">已启用优先</option>
                        ${target === 'global' ? '<option value="bound_first">已绑美化优先</option>' : ''}
                    </select>
                    <button type="button" class="tsb-th-smart-btn" title="按括号标签、分隔符前缀、版本号自动分组（不覆盖手动固定项）">
                        <i class="fa-solid fa-wand-magic-sparkles"></i> 智能分组
                    </button>
                    ${target === 'global' ? `
                        <button type="button" class="tsb-th-theme-grp-btn" title="把绑定了美化的脚本按主题归入文件夹">
                            <i class="fa-solid fa-brush"></i> 按主题归组
                        </button>
                    ` : ''}
                    <button type="button" class="tsb-th-open-btn" title="打开主题脚本管家完整分组界面">
                        <i class="fa-solid fa-folder-tree"></i> 管理
                    </button>
                </div>
            `);

            $bar.find('.tsb-th-sort-select').on('change', function () {
                const mode = String($(this).val() || '');
                if (!mode) return;
                if (applySortToNativeTrees(target, mode)) {
                    const label = $(this).find('option:selected').text();
                    notify(`已将${target === 'global' ? '全局' : target === 'character' ? '角色' : '预设'}脚本按「${label}」排好序！`, 'success');
                }
                $(this).val('');
            });

            $bar.find('.tsb-th-smart-btn').on('click', () => {
                smartAutoGroupScripts(target);
            });

            $bar.find('.tsb-th-theme-grp-btn').on('click', () => {
                autoGroupByThemeBindings();
            });

            $bar.find('.tsb-th-open-btn').on('click', () => {
                modalState.groupTarget = target;
                openModal('groups');
            });

            // 放在 VueDraggable 的父级外侧之前，绝不干扰 Vue 内部列表渲染与拖拽
            const $wrapper = $container.parent();
            if ($wrapper.length) {
                $wrapper.before($bar);
            } else {
                $container.before($bar);
            }
        }
    }

    function scheduleTavernHelperInject() {
        if (!getSettings().showInTavernHelper) return;
        clearTimeout(thInjectTimer);
        thInjectTimer = setTimeout(injectTavernHelperBars, 180);
    }

    // ==================== 快捷捆绑浮层 ====================

    function openQuickBindDialog(itemId, itemName, isFolder = false) {
        $('#tsb-quickbind-overlay').remove();

        const settings = getSettings();
        const themes = getAllThemes();
        const currentTheme = getCurrentTheme();

        const boundThemeSet = new Set();
        for (const b of settings.bindings) {
            if (Array.isArray(b.scriptIds) && b.scriptIds.includes(itemId)) {
                boundThemeSet.add(b.theme);
            }
        }

        const renderThemeItems = (filterText = '') => {
            const q = filterText.trim().toLowerCase();
            const list = themes.filter(t => !q || t.toLowerCase().includes(q));
            if (list.length === 0) {
                return `<div class="tsb-hint" style="padding:10px;text-align:center;">没有匹配的美化主题</div>`;
            }
            return list.map(t => {
                const checked = boundThemeSet.has(t) ? 'checked' : '';
                const isCur = t === currentTheme ? '<span class="tsb-badge tsb-badge-accent">当前</span>' : '';
                const hasRule = settings.bindings.some(b => b.theme === t)
                    ? '<span class="tsb-badge tsb-badge-muted">已有规则</span>'
                    : '<span class="tsb-badge tsb-badge-muted">将新建规则</span>';
                return `
                    <label class="tsb-check-item ${checked ? 'is-selected' : ''}">
                        <input type="checkbox" class="tsb-qb-theme-cb" value="${escapeHtml(t)}" ${checked}>
                        <span style="flex:1;">${escapeHtml(t)}</span>
                        ${isCur}
                        ${hasRule}
                    </label>
                `;
            }).join('');
        };

        const $qb = $(`
            <div id="tsb-quickbind-overlay">
                <div id="tsb-quickbind-box" role="dialog" aria-modal="true">
                    <div class="tsb-modal-header">
                        <div class="tsb-modal-title" style="font-size:14px;">
                            <i class="fa-solid fa-palette"></i>
                            <span>快捷捆绑美化</span>
                        </div>
                        <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-qb-close">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                    <div style="padding:12px; display:flex; flex-direction:column; gap:8px; overflow:hidden; flex:1;">
                        <div class="tsb-hint">
                            正在为${isFolder ? '整个分组' : '脚本'} <strong>${escapeHtml(itemName || '未命名')}</strong> 选择要绑定的美化主题（可多选）：
                        </div>
                        <div class="tsb-search-wrap" style="flex:none;">
                            <i class="fa-solid fa-magnifying-glass"></i>
                            <input type="text" class="tsb-input" id="tsb-qb-search" placeholder="搜索美化主题名...">
                        </div>
                        <div class="tsb-checklist" id="tsb-qb-list" style="max-height:none; flex:1;">
                            ${renderThemeItems('')}
                        </div>
                    </div>
                    <div class="tsb-modal-footer">
                        <button type="button" class="tsb-btn" id="tsb-qb-cancel">取消</button>
                        <button type="button" class="tsb-btn-primary" id="tsb-qb-save">
                            <i class="fa-solid fa-check"></i> 保存捆绑
                        </button>
                    </div>
                </div>
            </div>
        `);

        $('body').append($qb);

        const closeQb = () => $qb.remove();
        $qb.on('click', function (e) { if (e.target === this) closeQb(); });
        $qb.on('click', '#tsb-qb-close, #tsb-qb-cancel', closeQb);

        $qb.on('change', '.tsb-qb-theme-cb', function () {
            const t = this.value;
            if (this.checked) boundThemeSet.add(t);
            else boundThemeSet.delete(t);
            $(this).closest('.tsb-check-item').toggleClass('is-selected', this.checked);
        });

        $qb.on('input', '#tsb-qb-search', function () {
            $('#tsb-qb-list').html(renderThemeItems(String($(this).val() || '')));
        });

        $qb.on('click', '#tsb-qb-save', () => {
            const handledThemes = new Set();
            for (const b of settings.bindings) {
                handledThemes.add(b.theme);
                const hasIt = Array.isArray(b.scriptIds) && b.scriptIds.includes(itemId);
                const shouldHave = boundThemeSet.has(b.theme);
                if (shouldHave && !hasIt) b.scriptIds = [...(b.scriptIds || []), itemId];
                else if (!shouldHave && hasIt) b.scriptIds = b.scriptIds.filter(id => id !== itemId);
            }

            for (const t of boundThemeSet) {
                if (!handledThemes.has(t)) {
                    settings.bindings.unshift({
                        id: uuid(),
                        theme: t,
                        scriptIds: [itemId],
                        background: '',
                        characters: [],
                        sourceUrl: '',
                        note: '',
                    });
                }
            }

            saveSettings();
            closeQb();
            notify(`已更新「${itemName}」的美化捆绑（共 ${boundThemeSet.size} 个主题）`, 'success');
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
        notify('已导出配置备份 JSON', 'success');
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
                if (Array.isArray(data.pinnedScriptIds)) s.pinnedScriptIds = data.pinnedScriptIds;
                if (data.scriptTimestamps && typeof data.scriptTimestamps === 'object') {
                    s.scriptTimestamps = { ...s.scriptTimestamps, ...data.scriptTimestamps };
                }
                if (typeof data.minGroupSize === 'number') s.minGroupSize = data.minGroupSize;
                if (typeof data.bindingSort === 'string') s.bindingSort = data.bindingSort;
                if (typeof data.groupSort === 'string') s.groupSort = data.groupSort;
                saveSettings();
                notify('配置导入成功！', 'success');
                renderModal();
            } catch (err) {
                console.error('[ThemeScriptBinder] import failed:', err);
                notify('导入失败：JSON 文件格式不正确', 'error');
            }
        };
        input.click();
    }

    // ==================== 主弹窗管理 ====================

    function openModal(defaultTab = null) {
        if (defaultTab) modalState.activeTab = defaultTab;
        modalState.isOpen = true;
        invalidateTreesCache();
        renderModal();

        $(document).off('keydown.tsb').on('keydown.tsb', (e) => {
            if (e.key === 'Escape') {
                if ($('#tsb-quickbind-overlay').length) $('#tsb-quickbind-overlay').remove();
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
        $('#tsb-quickbind-overlay').remove();
        $('#tsb-modal-overlay').remove();
    }

    function renderModal() {
        if (!modalState.isOpen) return;

        let $overlay = $('#tsb-modal-overlay');
        if (!$overlay.length) {
            $overlay = $(`
                <div id="tsb-modal-overlay">
                    <div id="tsb-modal" role="dialog" aria-modal="true">
                        <div class="tsb-modal-header">
                            <div class="tsb-modal-title">
                                <i class="fa-solid fa-palette"></i>
                                <span>主题脚本管家</span>
                            </div>
                            <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-close-btn">
                                <i class="fa-solid fa-xmark"></i> 关闭
                            </button>
                        </div>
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
                        <div class="tsb-modal-body" id="tsb-modal-body"></div>
                        <div class="tsb-modal-footer">
                            <span class="tsb-hint" id="tsb-footer-status">点空白处或右侧按钮可随时退出</span>
                            <button type="button" class="tsb-btn tsb-footer-close-btn" id="tsb-footer-close-btn">
                                <i class="fa-solid fa-xmark"></i> 关闭面板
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
                    <i class="fa-solid fa-plus"></i> 新建捆绑
                </button>
                <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-capture-current-btn" title="抓取当前主题、已开启的全局脚本、当前背景和当前角色">
                    <i class="fa-solid fa-wand-magic-sparkles"></i> 抓取当前状态
                </button>
                <select class="tsb-select" id="tsb-binding-sort" style="margin-left:auto; font-size:12px;">
                    <option value="current_first" ${settings.bindingSort === 'current_first' ? 'selected' : ''}>排序：当前使用优先</option>
                    <option value="default" ${settings.bindingSort === 'default' ? 'selected' : ''}>排序：最新创建优先</option>
                    <option value="name_asc" ${settings.bindingSort === 'name_asc' ? 'selected' : ''}>排序：首字母 A→Z</option>
                    <option value="name_desc" ${settings.bindingSort === 'name_desc' ? 'selected' : ''}>排序：首字母 Z→A</option>
                    <option value="scripts_desc" ${settings.bindingSort === 'scripts_desc' ? 'selected' : ''}>排序：脚本数 多→少</option>
                </select>
            </div>

            <div class="tsb-toolbar">
                <div class="tsb-search-wrap">
                    <i class="fa-solid fa-magnifying-glass"></i>
                    <input type="text" class="tsb-input" id="tsb-binding-search" value="${escapeHtml(modalState.bindingSearch)}" placeholder="搜美化主题、绑定脚本、备注或原帖链接...">
                </div>
            </div>

            ${!isTavernHelperReady() ? `<div class="tsb-card" style="border-color:#ffda6a;"><i class="fa-solid fa-triangle-exclamation"></i> 未检测到酒馆助手 (JS-Slash-Runner) API，请确认已启用酒馆助手扩展。</div>` : ''}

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
            if (!theme) { notify('未能获取到当前主题名称', 'warning'); return; }
            const curScripts = getCurrentlyEnabledGlobalScriptIds();
            const curBg = getCurrentBackground();
            const curChar = getCurrentCharacterAvatar();

            const existing = settings.bindings.find(b => b.theme === theme);
            if (existing) {
                existing.scriptIds = curScripts;
                if (curBg) existing.background = curBg;
                if (curChar && !existing.characters.includes(curChar)) existing.characters.push(curChar);
                modalState.editingBindingId = existing.id;
                saveSettings();
                notify(`已更新「${theme}」的当前状态，可在下方微调后保存`, 'info');
            } else {
                const newB = {
                    id: uuid(),
                    theme,
                    scriptIds: curScripts,
                    background: curBg || '',
                    characters: curChar ? [curChar] : [],
                    sourceUrl: '',
                    note: '',
                };
                settings.bindings.unshift(newB);
                modalState.editingBindingId = newB.id;
                saveSettings();
                notify(`已抓取主题「${theme}」及 ${curScripts.length} 个已启用脚本，请按需取消勾选通用脚本！`, 'success');
            }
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
            .on('click', '.tsb-edit-binding-btn', function () {
                modalState.editingBindingId = $(this).data('id');
                renderBindingEditorSlot();
                document.getElementById('tsb-binding-editor-slot')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            })
            .on('click', '.tsb-del-binding-btn', function () {
                const id = $(this).data('id');
                const b = settings.bindings.find(x => x.id === id);
                if (!b) return;
                if (!confirm(`确定删除主题「${b.theme}」的捆绑规则吗？（不会删除主题和脚本本身）`)) return;
                settings.bindings = settings.bindings.filter(x => x.id !== id);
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

        const q = modalState.bindingSearch.trim().toLowerCase();
        let list = settings.bindings.slice();

        if (q) {
            list = list.filter(b => {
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
            list.sort((a, b) => ((b.theme === currentTheme ? 1 : 0) - (a.theme === currentTheme ? 1 : 0)));
        } else if (sortMode === 'name_asc') {
            list.sort((a, b) => zhCollator.compare(a.theme || '', b.theme || ''));
        } else if (sortMode === 'name_desc') {
            list.sort((a, b) => zhCollator.compare(b.theme || '', a.theme || ''));
        } else if (sortMode === 'scripts_desc') {
            list.sort((a, b) => (b.scriptIds?.length || 0) - (a.scriptIds?.length || 0));
        }

        if (list.length === 0) {
            $list.html(`
                <div class="tsb-empty">
                    <p>${q ? '没有找到匹配的主题捆绑规则～' : '还没有任何美化主题捆绑规则～'}</p>
                    ${!q ? '<p>点击上方「新建捆绑」或「抓取当前状态」，把美化和酒馆助手脚本绑在一起吧！</p>' : ''}
                </div>
            `);
            return;
        }

        $list.html(list.map(b => {
            const isCurrent = b.theme === currentTheme;
            const scriptBadges = (b.scriptIds || []).map(id => {
                const entry = scriptIndex.get(id);
                if (!entry) return `<span class="tsb-badge tsb-badge-muted"><i class="fa-solid fa-question"></i> 已删除脚本</span>`;
                const icon = entry.kind === 'folder' ? 'fa-folder' : 'fa-code';
                return `<span class="tsb-badge tsb-badge-accent"><i class="fa-solid ${icon}"></i> ${escapeHtml(entry.item.name || '未命名')}</span>`;
            }).join('');

            const bgBadge = b.background ? `<span class="tsb-badge"><i class="fa-solid fa-image"></i> 背景：${escapeHtml(b.background)}</span>` : '';
            const charBadges = (b.characters || []).map(av => `<span class="tsb-badge"><i class="fa-solid fa-user"></i> ${escapeHtml(charMap.get(av) || av)}</span>`).join('');
            const sourceBtn = b.sourceUrl
                ? `<button type="button" class="tsb-btn tsb-btn-link tsb-btn-sm tsb-open-source-btn" data-url="${escapeHtml(b.sourceUrl)}" title="查看或复制美化原帖链接">
                       <i class="fa-solid fa-arrow-up-right-from-square"></i> 原帖
                   </button>`
                : '';

            return `
                <div class="tsb-card ${isCurrent ? 'is-current' : ''}">
                    <div class="tsb-card-header">
                        <div class="tsb-card-title">
                            <i class="fa-solid fa-palette"></i>
                            <span>${escapeHtml(b.theme)}</span>
                            ${isCurrent ? '<span class="tsb-badge tsb-badge-accent">当前使用中</span>' : ''}
                        </div>
                        <div class="tsb-inline-row">
                            ${sourceBtn}
                            <button type="button" class="tsb-btn-primary tsb-btn-sm tsb-apply-binding-btn" data-id="${escapeHtml(b.id)}">
                                <i class="fa-solid fa-play"></i> 应用
                            </button>
                            <button type="button" class="tsb-btn tsb-btn-sm tsb-edit-binding-btn" data-id="${escapeHtml(b.id)}">
                                <i class="fa-solid fa-pen"></i>
                            </button>
                            <button type="button" class="tsb-btn tsb-btn-danger tsb-btn-sm tsb-del-binding-btn" data-id="${escapeHtml(b.id)}">
                                <i class="fa-solid fa-trash"></i>
                            </button>
                        </div>
                    </div>
                    ${b.note ? `<div class="tsb-hint" style="margin-top:4px;">${escapeHtml(b.note)}</div>` : ''}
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
            ? { id: '', theme: getCurrentTheme(), scriptIds: [], background: '', characters: [], sourceUrl: '', note: '' }
            : (settings.bindings.find(b => b.id === editingId) || { id: '', theme: '', scriptIds: [], background: '', characters: [], sourceUrl: '', note: '' });

        const themes = getAllThemes();
        const boundThemeNames = new Set(settings.bindings.map(b => b.theme));
        const globalTrees = getScriptTreesSafe('global', true);
        const allChars = getAllCharacters();
        const selectedScripts = new Set(binding.scriptIds || []);
        const selectedChars = new Set(binding.characters || []);

        const scriptToThemes = buildScriptToThemesMap(settings.bindings);
        const getOtherBoundBadges = (id) => {
            const boundThemes = (scriptToThemes.get(id) || []).filter(t => t !== binding.theme);
            if (boundThemes.length === 0) return '';
            return boundThemes.map(t =>
                `<span class="tsb-badge tsb-badge-warn" title="此脚本已被其他美化捆绑"><i class="fa-solid fa-link"></i> 已绑：${escapeHtml(t)}</span>`
            ).join('');
        };

        const themeListHtml = themes.map(t => {
            const isSel = t === binding.theme;
            const alreadyBadge = boundThemeNames.has(t) && t !== binding.theme
                ? '<span class="tsb-badge tsb-badge-muted">已有规则</span>' : '';
            return `
                <label class="tsb-check-item ${isSel ? 'is-selected' : ''}" data-search="${escapeHtml(t.toLowerCase())}">
                    <input type="radio" name="tsb-ed-theme-radio" class="tsb-ed-theme-radio" value="${escapeHtml(t)}" ${isSel ? 'checked' : ''}>
                    <span style="flex:1;">${escapeHtml(t)}</span>
                    ${alreadyBadge}
                </label>
            `;
        }).join('');

        let scriptChecklistHtml = '';
        if (globalTrees.length === 0) {
            scriptChecklistHtml = `<div class="tsb-hint" style="padding:8px;">当前没有可用的酒馆助手全局脚本</div>`;
        } else {
            for (const item of globalTrees) {
                if (item.type === 'folder') {
                    scriptChecklistHtml += `
                        <label class="tsb-check-item" data-search="${escapeHtml((item.name || '').toLowerCase())}">
                            <input type="checkbox" class="tsb-ed-script-cb" value="${escapeHtml(item.id)}" ${selectedScripts.has(item.id) ? 'checked' : ''}>
                            <i class="fa-solid fa-folder" style="color:${escapeHtml(item.color || '#6ea8fe')};"></i>
                            <strong>${escapeHtml(item.name || '未命名分组')}</strong>
                            <span class="tsb-hint">（整组 ${(item.scripts || []).length} 个）</span>
                            ${getOtherBoundBadges(item.id)}
                        </label>
                    `;
                    for (const sub of (item.scripts || [])) {
                        scriptChecklistHtml += `
                            <label class="tsb-check-item" style="padding-left:22px;" data-search="${escapeHtml((sub.name || '').toLowerCase())}">
                                <input type="checkbox" class="tsb-ed-script-cb" value="${escapeHtml(sub.id)}" ${selectedScripts.has(sub.id) ? 'checked' : ''}>
                                <i class="fa-solid fa-code" style="opacity:0.7;"></i>
                                <span>${escapeHtml(sub.name || '未命名脚本')}</span>
                                ${getOtherBoundBadges(sub.id)}
                            </label>
                        `;
                    }
                } else {
                    scriptChecklistHtml += `
                        <label class="tsb-check-item" data-search="${escapeHtml((item.name || '').toLowerCase())}">
                            <input type="checkbox" class="tsb-ed-script-cb" value="${escapeHtml(item.id)}" ${selectedScripts.has(item.id) ? 'checked' : ''}>
                            <i class="fa-solid fa-code" style="opacity:0.7;"></i>
                            <span>${escapeHtml(item.name || '未命名脚本')}</span>
                            ${getOtherBoundBadges(item.id)}
                        </label>
                    `;
                }
            }
        }

        const charChecklistHtml = allChars.length === 0
            ? `<div class="tsb-hint" style="padding:8px;">暂无角色卡</div>`
            : allChars.map(c => `
                <label class="tsb-check-item" data-search="${escapeHtml(c.name.toLowerCase())}">
                    <input type="checkbox" class="tsb-ed-char-cb" value="${escapeHtml(c.avatar)}" ${selectedChars.has(c.avatar) ? 'checked' : ''}>
                    <span>${escapeHtml(c.name)}</span>
                </label>
            `).join('');

        const initialBgOptions = `<option value="">（不修改背景）</option>` +
            (cachedBackgrounds.length > 0
                ? cachedBackgrounds.map(bg => `<option value="${escapeHtml(bg)}" ${bg === binding.background ? 'selected' : ''}>${escapeHtml(bg)}</option>`).join('')
                : (binding.background ? `<option value="${escapeHtml(binding.background)}" selected>${escapeHtml(binding.background)}</option>` : '<option value="" disabled>正在加载背景列表...</option>'));

        $slot.html(`
            <div class="tsb-form-section" id="tsb-binding-editor">
                <div class="tsb-card-title" style="margin-bottom:10px;">
                    <i class="fa-solid fa-pen-to-square"></i>
                    <span>${isNew ? '新建主题捆绑' : '编辑主题捆绑'}</span>
                </div>

                <div class="tsb-field">
                    <label>1. 选择美化主题（必选，支持搜索） <span class="tsb-badge tsb-badge-accent" id="tsb-ed-theme-preview">${escapeHtml(binding.theme || '未选择')}</span></label>
                    <input type="text" class="tsb-input" id="tsb-ed-theme-filter" placeholder="输入关键词搜索美化主题...">
                    <div class="tsb-checklist" id="tsb-ed-theme-list" style="max-height:145px;">${themeListHtml}</div>
                </div>

                <div class="tsb-field">
                    <label>2. 捆绑酒馆助手全局脚本 / 分组（黄色标签表示已绑过其他美化）</label>
                    <input type="text" class="tsb-input" id="tsb-ed-script-filter" placeholder="搜索脚本名...">
                    <div class="tsb-checklist" id="tsb-ed-script-list">${scriptChecklistHtml}</div>
                </div>

                <div class="tsb-field">
                    <label>3. 美化原帖链接（可选：方便以后找回作者原帖更新）</label>
                    <input type="url" class="tsb-input" id="tsb-ed-source-url" value="${escapeHtml(binding.sourceUrl || '')}" placeholder="https://...（Discord / 社区帖 / GitHub 链接）">
                </div>

                <div class="tsb-field">
                    <label>4. 捆绑背景图（可选）</label>
                    <select class="tsb-select" id="tsb-ed-bg">${initialBgOptions}</select>
                </div>

                <div class="tsb-field">
                    <label>5. 捆绑角色卡（可选：切到该角色时自动套用本美化与脚本）</label>
                    <input type="text" class="tsb-input" id="tsb-ed-char-filter" placeholder="搜索角色名...">
                    <div class="tsb-checklist" id="tsb-ed-char-list" style="max-height:130px;">${charChecklistHtml}</div>
                </div>

                <div class="tsb-field">
                    <label>备注（可选）</label>
                    <input type="text" class="tsb-input" id="tsb-ed-note" value="${escapeHtml(binding.note || '')}" placeholder="例如：版本 v2.1 / 需配合某字体使用">
                </div>

                <div class="tsb-inline-row" style="justify-content:flex-end; margin-top:8px;">
                    <button type="button" class="tsb-btn" id="tsb-ed-cancel">取消</button>
                    <button type="button" class="tsb-btn-primary" id="tsb-ed-save">
                        <i class="fa-solid fa-floppy-disk"></i> 保存捆绑
                    </button>
                </div>
            </div>
        `);

        if (cachedBackgrounds.length === 0) {
            fetchAllBackgroundsLazy().then(bgs => {
                const $bgSel = $('#tsb-ed-bg');
                if (!$bgSel.length) return;
                const curVal = binding.background || '';
                const opts = `<option value="">（不修改背景）</option>` + bgs.map(bg =>
                    `<option value="${escapeHtml(bg)}" ${bg === curVal ? 'selected' : ''}>${escapeHtml(bg)}</option>`
                ).join('');
                $bgSel.html(opts);
            });
        }

        const $ed = $slot.find('#tsb-binding-editor');

        $ed.on('change', '.tsb-ed-theme-radio', function () {
            const val = this.value;
            $ed.find('#tsb-ed-theme-list .tsb-check-item').removeClass('is-selected');
            $(this).closest('.tsb-check-item').addClass('is-selected');
            $ed.find('#tsb-ed-theme-preview').text(val);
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

        bindFilter('#tsb-ed-theme-filter', '#tsb-ed-theme-list');
        bindFilter('#tsb-ed-script-filter', '#tsb-ed-script-list');
        bindFilter('#tsb-ed-char-filter', '#tsb-ed-char-list');

        $ed.find('#tsb-ed-cancel').on('click', () => {
            modalState.editingBindingId = null;
            renderBindingEditorSlot();
        });

        $ed.find('#tsb-ed-save').on('click', () => {
            const theme = String($ed.find('.tsb-ed-theme-radio:checked').val() || '').trim();
            if (!theme) { notify('请先选择一个美化主题', 'warning'); return; }
            const scriptIds = $ed.find('.tsb-ed-script-cb:checked').toArray().map(el => el.value);
            const background = String($ed.find('#tsb-ed-bg').val() || '');
            const characters = $ed.find('.tsb-ed-char-cb:checked').toArray().map(el => el.value);
            const sourceUrl = String($ed.find('#tsb-ed-source-url').val() || '').trim();
            const note = String($ed.find('#tsb-ed-note').val() || '').trim();

            if (modalState.editingBindingId === 'NEW') {
                const dup = settings.bindings.find(b => b.theme === theme);
                if (dup) {
                    if (!confirm(`主题「${theme}」已有捆绑规则，是否覆盖它？`)) return;
                    dup.scriptIds = scriptIds;
                    dup.background = background;
                    dup.characters = characters;
                    dup.sourceUrl = sourceUrl;
                    dup.note = note;
                } else {
                    settings.bindings.unshift({
                        id: uuid(), theme, scriptIds, background, characters, sourceUrl, note,
                    });
                }
            } else {
                const existing = settings.bindings.find(b => b.id === modalState.editingBindingId);
                if (existing) {
                    existing.theme = theme;
                    existing.scriptIds = scriptIds;
                    existing.background = background;
                    existing.characters = characters;
                    existing.sourceUrl = sourceUrl;
                    existing.note = note;
                }
            }

            saveSettings();
            modalState.editingBindingId = null;
            notify(`已保存主题「${theme}」的捆绑规则`, 'success');
            renderBindingEditorSlot();
            renderBindingsListOnly();
        });
    }

    // ==================== Tab 2: 脚本分组 ====================

    function renderGroupsTab($body) {
        if (!isTavernHelperReady()) {
            $body.html(`<div class="tsb-empty">未检测到酒馆助手 (JS-Slash-Runner)，请先启用酒馆助手后再管理脚本分组。</div>`);
            return;
        }

        const settings = getSettings();
        const target = modalState.groupTarget;

        $body.html(`
            <div class="tsb-toolbar">
                <select class="tsb-select" id="tsb-grp-target" title="选择要整理的酒馆助手脚本库">
                    <option value="global" ${target === 'global' ? 'selected' : ''}>全局脚本</option>
                    <option value="character" ${target === 'character' ? 'selected' : ''}>当前角色脚本</option>
                    <option value="preset" ${target === 'preset' ? 'selected' : ''}>当前预设脚本</option>
                </select>
                <div class="tsb-search-wrap">
                    <i class="fa-solid fa-magnifying-glass"></i>
                    <input type="text" class="tsb-input" id="tsb-grp-search" value="${escapeHtml(modalState.groupSearch)}" placeholder="搜脚本名或说明...">
                </div>
                <select class="tsb-select" id="tsb-grp-filter">
                    <option value="all" ${modalState.groupFilter === 'all' ? 'selected' : ''}>筛选：全部</option>
                    <option value="enabled" ${modalState.groupFilter === 'enabled' ? 'selected' : ''}>筛选：仅已启用</option>
                    <option value="ungrouped" ${modalState.groupFilter === 'ungrouped' ? 'selected' : ''}>筛选：仅未分组</option>
                </select>
                <select class="tsb-select" id="tsb-grp-sort" title="导入时间：新导入脚本记录精确时间，旧脚本按原导入先后顺序">
                    <option value="original" ${settings.groupSort === 'original' ? 'selected' : ''}>排序：助手原顺序</option>
                    <option value="name_asc" ${settings.groupSort === 'name_asc' ? 'selected' : ''}>排序：首字母 A→Z</option>
                    <option value="name_desc" ${settings.groupSort === 'name_desc' ? 'selected' : ''}>排序：首字母 Z→A</option>
                    <option value="time_desc" ${settings.groupSort === 'time_desc' ? 'selected' : ''}>排序：导入时间 新→旧</option>
                    <option value="time_asc" ${settings.groupSort === 'time_asc' ? 'selected' : ''}>排序：导入时间 旧→新</option>
                    <option value="enabled_first" ${settings.groupSort === 'enabled_first' ? 'selected' : ''}>排序：已启用优先</option>
                    <option value="bound_first" ${settings.groupSort === 'bound_first' ? 'selected' : ''}>排序：已绑美化优先</option>
                </select>
            </div>

            <div class="tsb-toolbar">
                <button type="button" class="tsb-btn-primary tsb-btn-sm" id="tsb-smart-group-btn" title="自动识别括号标签、分隔符前缀、版本号和共同前缀；不会动已📌手动固定的脚本">
                    <i class="fa-solid fa-wand-magic-sparkles"></i> 智能整理
                </button>
                <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-new-folder-btn">
                    <i class="fa-solid fa-folder-plus"></i> 新建分组
                </button>
                <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-toggle-batch-btn">
                    <i class="fa-solid fa-list-check"></i> ${modalState.batchMode ? '退出批量' : '批量整理'}
                </button>
                ${target === 'global' ? `
                    <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-auto-group-btn" title="将已绑定给美化主题的脚本自动归入对应的主题文件夹">
                        <i class="fa-solid fa-brush"></i> 按主题归组
                    </button>
                ` : ''}
                <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-sync-sort-native-btn" title="把当前的排序顺序永久同步写回酒馆助手原生列表">
                    <i class="fa-solid fa-arrow-down-a-z"></i> 同步排序到助手
                </button>
            </div>

            <div id="tsb-groups-list"></div>
        `);

        $('#tsb-footer-status').text('📌 图钉=手动固定，智能整理不覆盖 · 可点「绑美化」');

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

        $body.find('#tsb-smart-group-btn').on('click', () => {
            if (smartAutoGroupScripts(target)) {
                renderGroupsListOnly();
            }
        });

        $body.find('#tsb-sync-sort-native-btn').on('click', () => {
            const mode = settings.groupSort || 'original';
            if (mode === 'original') {
                notify('请先在上方「排序」下拉框选择一个排序方式（如首字母或导入时间）', 'warning');
                return;
            }
            if (applySortToNativeTrees(target, mode)) {
                notify('已将当前排序同步写回酒馆助手原生列表！', 'success');
                renderGroupsListOnly();
            }
        });

        $body.find('#tsb-new-folder-btn').on('click', () => {
            const name = prompt('请输入新分组名称（例如：美化配套、状态栏、工具脚本）：');
            if (!name || !name.trim()) return;
            const trees = getScriptTreesSafe(target, true);
            const fCount = trees.filter(x => x.type === 'folder').length;
            const color = FOLDER_COLORS[fCount % FOLDER_COLORS.length];
            if (createFolder(target, name.trim(), color)) {
                notify(`已创建分组「${name.trim()}」`, 'success');
                renderGroupsListOnly();
            }
        });

        $body.find('#tsb-toggle-batch-btn').on('click', function () {
            modalState.batchMode = !modalState.batchMode;
            if (!modalState.batchMode) modalState.selectedScriptIds.clear();
            $(this).html(`<i class="fa-solid fa-list-check"></i> ${modalState.batchMode ? '退出批量' : '批量整理'}`);
            renderGroupsListOnly();
        });

        $body.find('#tsb-auto-group-btn').on('click', () => {
            autoGroupByThemeBindings();
            renderGroupsListOnly();
        });

        // 事件委托
        $body.find('#tsb-groups-list')
            .on('click', '.tsb-folder-toggle-collapse', function () {
                const fid = $(this).data('folder-id');
                if (modalState.collapsedFolders.has(fid)) modalState.collapsedFolders.delete(fid);
                else modalState.collapsedFolders.add(fid);
                renderGroupsListOnly();
            })
            .on('click', '.tsb-pin-btn', function (e) {
                e.stopPropagation();
                const sid = String($(this).data('id'));
                const nowPinned = !isScriptPinned(sid);
                setScriptsPinned([sid], nowPinned);
                notify(nowPinned ? '已固定：智能整理将跳过此脚本' : '已取消固定：智能整理将重新处理此脚本', 'info');
                renderGroupsListOnly();
            })
            .on('click', '.tsb-quickbind-btn', function (e) {
                e.stopPropagation();
                const id = String($(this).data('id'));
                const name = String($(this).data('name') || '未命名');
                const isFolder = $(this).data('is-folder') === 1 || $(this).data('is-folder') === '1';
                openQuickBindDialog(id, name, isFolder);
            })
            .on('click', '.tsb-folder-link-btn', function (e) {
                e.stopPropagation();
                const fid = String($(this).data('folder-id'));
                const curUrl = settings.folderMeta[fid]?.sourceUrl || '';
                const choice = prompt(curUrl ? '修改分组原帖链接（留空保存可清除）：' : '为此分组添加原帖/来源链接（可选）：', curUrl);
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
            .on('click', '.tsb-rename-folder-btn', function (e) {
                e.stopPropagation();
                const fid = String($(this).data('folder-id'));
                const trees = getScriptTreesSafe(target, true);
                const f = trees.find(x => x.type === 'folder' && x.id === fid);
                if (!f) return;
                const newName = prompt('修改分组名称：', f.name || '');
                if (newName === null) return;
                const nextColor = FOLDER_COLORS[(FOLDER_COLORS.indexOf(f.color) + 1) % FOLDER_COLORS.length];
                const changeColor = confirm('是否顺便切换一下分组标记颜色？\n点“确定”换色，点“取消”保持原色。');
                if (renameFolder(target, fid, newName, changeColor ? nextColor : f.color)) {
                    renderGroupsListOnly();
                }
            })
            .on('click', '.tsb-dissolve-folder-btn', function (e) {
                e.stopPropagation();
                const fid = String($(this).data('folder-id'));
                const trees = getScriptTreesSafe(target, true);
                const f = trees.find(x => x.type === 'folder' && x.id === fid);
                if (!f) return;
                if (!confirm(`确定解散分组「${f.name}」吗？\n分组内的 ${(f.scripts || []).length} 个脚本会被安全放回“未分组”，不会被删除。`)) return;
                if (dissolveFolder(target, fid)) {
                    notify(`已解散分组「${f.name}」`, 'info');
                    renderGroupsListOnly();
                }
            })
            .on('change', '.tsb-toggle-item', function () {
                toggleItemEnabled(target, String($(this).data('id')), $(this).is(':checked'));
                renderGroupsListOnly();
            })
            .on('change', '.tsb-move-single', function () {
                const sid = String($(this).data('script-id'));
                const dest = String($(this).val());
                if (moveScriptsToFolder(target, [sid], dest, { markPinned: true })) {
                    renderGroupsListOnly();
                }
            })
            .on('change', '.tsb-batch-cb', function () {
                const sid = this.value;
                if (this.checked) modalState.selectedScriptIds.add(sid);
                else modalState.selectedScriptIds.delete(sid);
                $('#tsb-batch-count').text(modalState.selectedScriptIds.size);
            })
            .on('click', '#tsb-batch-move-btn', () => {
                if (modalState.selectedScriptIds.size === 0) { notify('请先勾选至少一个脚本', 'warning'); return; }
                const dest = String($('#tsb-batch-dest').val());
                if (moveScriptsToFolder(target, Array.from(modalState.selectedScriptIds), dest, { markPinned: true })) {
                    notify(`已移动并固定 ${modalState.selectedScriptIds.size} 个脚本`, 'success');
                    modalState.selectedScriptIds.clear();
                    renderGroupsListOnly();
                }
            })
            .on('click', '#tsb-batch-new-folder-btn', () => {
                if (modalState.selectedScriptIds.size === 0) { notify('请先勾选至少一个脚本', 'warning'); return; }
                const name = prompt('请输入新分组名称：');
                if (!name || !name.trim()) return;
                const trees = getScriptTreesSafe(target, true);
                const fCount = trees.filter(x => x.type === 'folder').length;
                const color = FOLDER_COLORS[fCount % FOLDER_COLORS.length];
                if (createFolder(target, name.trim(), color, Array.from(modalState.selectedScriptIds))) {
                    notify(`已新建分组「${name.trim()}」并移入 ${modalState.selectedScriptIds.size} 个脚本`, 'success');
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
        const scriptToThemes = target === 'global' ? buildScriptToThemesMap(settings.bindings) : null;
        const pinnedSet = new Set(settings.pinnedScriptIds || []);

        const folders = trees.filter(x => x.type === 'folder');
        const rootScripts = trees.filter(x => x.type !== 'folder');
        const q = modalState.groupSearch.trim().toLowerCase();
        const sortMode = settings.groupSort || 'original';

        const getThemesFor = (id, parentId = null) => {
            if (!scriptToThemes) return [];
            const set = new Set(scriptToThemes.get(id) || []);
            if (parentId) {
                for (const t of (scriptToThemes.get(parentId) || [])) set.add(t);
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
            const boundThemes = target === 'global' ? getThemesFor(s.id, parentFolderId) : [];
            const themeBadges = boundThemes.map(t =>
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
                        <button type="button" class="tsb-btn tsb-btn-sm tsb-btn-pin tsb-pin-btn ${pinned ? 'is-pinned' : ''}" data-id="${escapeHtml(s.id)}" title="${pinned ? '已手动固定（智能整理不会移动它），点击取消固定' : '点击固定当前位置，防止智能整理移动'}">
                            <i class="fa-solid fa-thumbtack"></i>
                        </button>
                        ${target === 'global' ? `
                            <button type="button" class="tsb-btn tsb-btn-sm tsb-quickbind-btn" data-id="${escapeHtml(s.id)}" data-name="${escapeHtml(s.name || '未命名')}" data-is-folder="0" title="直接捆绑/解绑美化主题">
                                <i class="fa-solid fa-palette"></i> 绑美化
                            </button>
                        ` : ''}
                        <select class="tsb-select tsb-move-single" data-script-id="${escapeHtml(s.id)}" style="padding:3px 6px; font-size:12px; max-width:112px;">
                            ${folderSelectOptions(parentFolderId)}
                        </select>
                        <label class="tsb-switch" title="开启/关闭脚本">
                            <input type="checkbox" class="tsb-toggle-item" data-id="${escapeHtml(s.id)}" ${s.enabled ? 'checked' : ''}>
                            <span class="tsb-slider"></span>
                        </label>
                    </div>
                </div>
            `;
        };

        let html = '';

        if (modalState.groupFilter !== 'ungrouped') {
            const sortedFolders = sortScriptItems(folders, sortMode, { scriptToThemes });
            for (const f of sortedFolders) {
                const folderNameMatches = q && (f.name || '').toLowerCase().includes(q);
                const visibleScripts = sortScriptItems(
                    (f.scripts || []).filter(s => folderNameMatches || matchScript(s)),
                    sortMode,
                    { scriptToThemes, parentId: f.id }
                );
                if (q && !folderNameMatches && visibleScripts.length === 0) continue;
                if (modalState.groupFilter === 'enabled' && !f.enabled && visibleScripts.length === 0) continue;

                const isCollapsed = modalState.collapsedFolders.has(f.id) && !q;
                const enabledSubCount = (f.scripts || []).filter(s => s.enabled).length;
                const folderUrl = settings.folderMeta[f.id]?.sourceUrl || '';
                const folderBoundThemes = target === 'global' ? (scriptToThemes.get(f.id) || []) : [];

                html += `
                    <div class="tsb-folder-block" data-folder-id="${escapeHtml(f.id)}">
                        <div class="tsb-folder-head">
                            <div class="tsb-folder-left tsb-folder-toggle-collapse" data-folder-id="${escapeHtml(f.id)}">
                                <i class="fa-solid ${isCollapsed ? 'fa-chevron-right' : 'fa-chevron-down'}" style="font-size:11px; opacity:0.7;"></i>
                                <span class="tsb-folder-color-dot" style="background:${escapeHtml(f.color || '#6ea8fe')};"></span>
                                <span class="tsb-folder-name">${escapeHtml(f.name || '未命名分组')}</span>
                                <span class="tsb-badge tsb-badge-muted">${enabledSubCount}/${(f.scripts || []).length}</span>
                                ${folderBoundThemes.map(t => `<span class="tsb-badge tsb-badge-accent"><i class="fa-solid fa-palette"></i> ${escapeHtml(t)}</span>`).join('')}
                            </div>
                            <div class="tsb-folder-actions">
                                ${folderUrl ? `
                                    <button type="button" class="tsb-btn tsb-btn-link tsb-btn-sm tsb-open-folder-url-btn" data-url="${escapeHtml(folderUrl)}" title="打开或复制原帖链接">
                                        <i class="fa-solid fa-arrow-up-right-from-square"></i> 原帖
                                    </button>
                                ` : ''}
                                <button type="button" class="tsb-btn tsb-btn-sm tsb-folder-link-btn" data-folder-id="${escapeHtml(f.id)}" title="${folderUrl ? '修改/清除原帖链接' : '添加原帖链接'}">
                                    <i class="fa-solid fa-link"></i>
                                </button>
                                ${target === 'global' ? `
                                    <button type="button" class="tsb-btn tsb-btn-sm tsb-quickbind-btn" data-id="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name || '未命名分组')}" data-is-folder="1" title="将整个分组捆绑给美化主题">
                                        <i class="fa-solid fa-palette"></i> 绑美化
                                    </button>
                                ` : ''}
                                <button type="button" class="tsb-btn tsb-btn-sm tsb-rename-folder-btn" data-folder-id="${escapeHtml(f.id)}" title="重命名/改色">
                                    <i class="fa-solid fa-pen"></i>
                                </button>
                                <button type="button" class="tsb-btn tsb-btn-danger tsb-btn-sm tsb-dissolve-folder-btn" data-folder-id="${escapeHtml(f.id)}" title="解散分组（脚本移回未分组，不删除脚本）">
                                    <i class="fa-solid fa-folder-minus"></i>
                                </button>
                                <label class="tsb-switch" title="整组总开关">
                                    <input type="checkbox" class="tsb-toggle-item" data-id="${escapeHtml(f.id)}" ${f.enabled ? 'checked' : ''}>
                                    <span class="tsb-slider"></span>
                                </label>
                            </div>
                        </div>
                        ${isCollapsed ? '' : `
                            <div class="tsb-folder-body">
                                ${visibleScripts.length > 0
                                    ? visibleScripts.map(s => renderScriptRow(s, f.id)).join('')
                                    : '<div class="tsb-hint" style="padding:6px 4px;">该分组内暂无匹配脚本</div>'}
                            </div>
                        `}
                    </div>
                `;
            }
        }

        const visibleRoot = sortScriptItems(rootScripts.filter(matchScript), sortMode, { scriptToThemes });
        html += `
            <div class="tsb-folder-block">
                <div class="tsb-folder-head" style="cursor:default;">
                    <div class="tsb-folder-left">
                        <i class="fa-solid fa-inbox" style="opacity:0.75;"></i>
                        <span class="tsb-folder-name">未分组脚本</span>
                        <span class="tsb-badge tsb-badge-muted">${visibleRoot.length}</span>
                    </div>
                </div>
                <div class="tsb-folder-body">
                    ${visibleRoot.length > 0
                        ? visibleRoot.map(s => renderScriptRow(s, null)).join('')
                        : '<div class="tsb-hint" style="padding:6px 4px;">没有未分组的脚本，超整洁！</div>'}
                </div>
            </div>
        `;

        if (modalState.batchMode) {
            html += `
                <div class="tsb-batch-bar">
                    <span>已选 <strong id="tsb-batch-count">${modalState.selectedScriptIds.size}</strong> 个脚本</span>
                    <div class="tsb-inline-row">
                        <select class="tsb-select" id="tsb-batch-dest" style="font-size:12px; padding:4px 8px;">
                            ${folderSelectOptions(null)}
                        </select>
                        <button type="button" class="tsb-btn-primary tsb-btn-sm" id="tsb-batch-move-btn">移动到此分组</button>
                        <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-batch-new-folder-btn">新建分组并移入</button>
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
                    <div class="tsb-hint">总开关。关闭后切换主题或角色不会自动改动脚本与背景。</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-enabled" ${s.enabled ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>在酒馆助手原生页面显示分组与排序条</strong>
                    <div class="tsb-hint">开启后，在酒馆助手扩展的脚本库上方直接显示「首字母 / 导入时间排序」和「智能分组」快捷条；关闭后立即隐藏，不留残留。</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-show-th" ${s.showInTavernHelper ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>智能整理最小成组数量</strong>
                    <div class="tsb-hint">至少有几个同特征（标签/前缀/版本号）脚本时才自动建组。</div>
                </div>
                <select class="tsb-select" id="tsb-set-min-group" style="width:76px;">
                    ${[2, 3, 4, 5].map(n => `<option value="${n}" ${Number(s.minGroupSize) === n ? 'selected' : ''}>${n} 个</option>`).join('')}
                </select>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>独占美化脚本（推荐开启）</strong>
                    <div class="tsb-hint">切换主题时，自动关闭“其他主题捆绑过”的专属脚本，防止不同美化互相冲突；通用脚本不受影响。</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-exclusive" ${s.exclusiveScripts ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>切换角色时自动切换对应美化与脚本</strong>
                    <div class="tsb-hint">给某套美化绑定角色后，切到该角色聊天时会自动套用整套美化、脚本和背景。</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-autochar" ${s.autoSwitchOnChar ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>切换背景时同时锁定为当前聊天背景</strong>
                    <div class="tsb-hint">默认仅修改全局背景；开启后可覆盖当前聊天锁定的专属背景。</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-lockbg" ${s.lockBgOnChat ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>联动切换时显示提示弹窗 (Toast)</strong>
                    <div class="tsb-hint">自动开启/关闭脚本时在角落弹出简短提示。</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-toast" ${s.showToast ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>配置备份与跨设备同步 (JSON)</strong>
                    <div class="tsb-hint">导入/导出你的主题捆绑规则、原帖链接、固定脚本和导入时间记录。</div>
                </div>
                <div class="tsb-inline-row">
                    <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-export-cfg-btn"><i class="fa-solid fa-download"></i> 导出</button>
                    <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-import-cfg-btn"><i class="fa-solid fa-upload"></i> 导入</button>
                </div>
            </div>
        `);

        $('#tsb-footer-status').text('v1.2.0 · 零全局观察器，轻量不卡酒馆');

        $body.find('#tsb-set-enabled').on('change', function () { s.enabled = $(this).is(':checked'); saveSettings(); });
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

        container.append(`
            <div id="tsb_settings_root" class="extension_container">
                <div class="inline-drawer">
                    <div class="inline-drawer-toggle inline-drawer-header">
                        <b>🎨 主题脚本管家 (Theme & Script Binder)</b>
                        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                    </div>
                    <div class="inline-drawer-content" id="tsb_drawer_content">
                        <div class="tsb-inline-card">
                            <div class="tsb-hint">
                                美化主题与酒馆助手脚本一键捆绑联动；支持智能分组、首字母/导入时间排序，并可选嵌入酒馆助手原生页面。
                            </div>
                            <div class="tsb-inline-row">
                                <button type="button" class="tsb-btn-primary" id="tsb-open-bindings-btn">
                                    <i class="fa-solid fa-link"></i> 管理主题捆绑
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

        // 首次记录现有脚本顺序时间戳，为“导入时间排序”打基准
        if (isTavernHelperReady()) {
            getScriptTreesSafe('global', false);
        }

        // 监听美化主题下拉框切换
        $(document).off('change.tsb', '#themes').on('change.tsb', '#themes', onThemeDropdownChanged);

        // 轻量按需挂载酒馆助手原生页面工具条：仅当用户点击扩展设置区时检查，零 MutationObserver
        $('#extensions_settings, #extensions_settings2')
            .off('click.tsb_th')
            .on('click.tsb_th', scheduleTavernHelperInject);
        scheduleTavernHelperInject();

        const ctx = getCtx();
        if (ctx?.eventSource && ctx?.eventTypes?.CHAT_CHANGED) {
            ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, onChatChanged);
        }

        console.log('[ThemeScriptBinder] 主题脚本管家 v1.2.0 已加载');
    }

    jQuery(() => {
        const ctx = getCtx();
        if (ctx?.eventSource && ctx?.eventTypes?.APP_READY) {
            ctx.eventSource.on(ctx.eventTypes.APP_READY, init);
        }
        setTimeout(init, 600);
    });
})();

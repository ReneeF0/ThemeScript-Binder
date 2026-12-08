(() => {
    'use strict';

    const EXT_NAME = 'theme_script_binder';
    const STORAGE_VERSION = 1;

    const DEFAULT_SETTINGS = {
        version: STORAGE_VERSION,
        enabled: true,
        exclusiveScripts: true,
        autoSwitchOnChar: true,
        lockBgOnChat: false,
        showToast: true,
        bindings: [],
    };

    const FOLDER_COLORS = [
        '#6ea8fe', '#e685b5', '#75b798', '#ffda6a',
        '#a370f7', '#fd7e14', '#6edff6', '#ea868f',
    ];

    let isApplying = false;
    let cachedBackgrounds = [];
    let modalState = {
        isOpen: false,
        activeTab: 'bindings', // 'bindings' | 'groups' | 'settings'
        editingBindingId: null, // null = not editing, 'NEW' = creating, or binding.id
        groupTarget: 'global', // 'global' | 'character' | 'preset'
        searchQuery: '',
        filterMode: 'all', // 'all' | 'enabled' | 'ungrouped'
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

    function notify(msg, type = 'info') {
        const s = getSettings();
        if (!s.showToast && type === 'info') return;
        if (window.toastr && typeof window.toastr[type] === 'function') {
            window.toastr[type](msg, '主题脚本管家');
        } else {
            console.log(`[ThemeScriptBinder][${type}] ${msg}`);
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

    function getScriptTreesSafe(type = 'global') {
        if (!isTavernHelperReady()) return [];
        try {
            const trees = window.TavernHelper.getScriptTrees({ type });
            return Array.isArray(trees) ? trees : [];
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
            return true;
        } catch (err) {
            console.error(`[ThemeScriptBinder] replaceScriptTrees(${type}) failed:`, err);
            notify('保存酒馆助手脚本失败，请查看控制台日志', 'error');
            return false;
        }
    }

    /**
     * 扁平化获取所有脚本和文件夹的索引映射
     */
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

    /**
     * 获取当前已启用的全局脚本 ID 列表（用于一键抓取当前状态）
     */
    function getCurrentlyEnabledGlobalScriptIds() {
        const trees = getScriptTreesSafe('global');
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
            .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    }

    function getCurrentCharacterAvatar() {
        const ctx = getCtx();
        if (!ctx || ctx.characterId === undefined || ctx.characterId === null) return '';
        const char = ctx.characters?.[ctx.characterId];
        return char?.avatar || '';
    }

    async function fetchAllBackgrounds(forceRefresh = false) {
        if (!forceRefresh && cachedBackgrounds.length > 0) {
            return cachedBackgrounds;
        }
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

        cachedBackgrounds = Array.from(fromDom).sort((a, b) => a.localeCompare(b, 'zh-CN'));
        return cachedBackgrounds;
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

        // 1. 若用户开启了“同时锁定为当前聊天背景”
        if (settings.lockBgOnChat && ctx?.eventSource && ctx?.eventTypes?.FORCE_SET_BACKGROUND) {
            const encoded = encodeURIComponent(bgFile);
            ctx.eventSource.emit(ctx.eventTypes.FORCE_SET_BACKGROUND, {
                url: `url("backgrounds/${encoded}")`,
                path: bgFile,
            });
            return;
        }

        // 2. 优先通过酒馆原生缩略图触发，完整走原生 setBackground 逻辑并保存设置
        const $el = $('#bg_menu_content .bg_example, #bg_custom_content .bg_example').filter(function () {
            return $(this).attr('bgfile') === bgFile;
        }).first();

        if ($el.length) {
            $el.trigger('click');
            return;
        }

        // 3. 兜底直接更新 #bg1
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

    /**
     * 收集所有绑定规则中引用过的脚本/文件夹 ID（只管理这些“主题专属脚本”，绝不误伤通用脚本）
     */
    function getManagedScriptIdSet(bindings) {
        const managed = new Set();
        for (const b of bindings) {
            for (const id of (b.scriptIds || [])) {
                managed.add(id);
            }
        }
        return managed;
    }

    /**
     * 应用某个主题对应的脚本与背景
     */
    function applyScriptsAndBgForTheme(themeName, { applyBg = true, explicitBinding = null } = {}) {
        const settings = getSettings();
        if (!settings.enabled) return;

        const binding = explicitBinding || settings.bindings.find(b => b.theme === themeName);
        const targetIds = new Set(binding?.scriptIds || []);
        const managedIds = getManagedScriptIdSet(settings.bindings);

        let changedCount = 0;

        if (isTavernHelperReady() && (targetIds.size > 0 || (settings.exclusiveScripts && managedIds.size > 0))) {
            const trees = getScriptTreesSafe('global');
            let dirty = false;

            // 先处理：如果开启了独占模式，关闭所有被其他主题管理、但不在当前目标里的脚本/文件夹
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
                    } else {
                        if (managedIds.has(item.id) && !targetIds.has(item.id) && item.enabled) {
                            item.enabled = false;
                            dirty = true;
                            changedCount++;
                        }
                    }
                }
            }

            // 再处理：开启当前主题绑定的脚本/文件夹
            for (const item of trees) {
                if (item.type === 'folder') {
                    const folderTargeted = targetIds.has(item.id);
                    if (folderTargeted && !item.enabled) {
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
                    // 若子脚本被绑定开启，必须确保父文件夹也是开启状态，酒馆助手才会运行该子脚本
                    if (hasTargetedChild && !item.enabled) {
                        item.enabled = true;
                        dirty = true;
                    }
                } else {
                    if (targetIds.has(item.id) && !item.enabled) {
                        item.enabled = true;
                        dirty = true;
                        changedCount++;
                    }
                }
            }

            if (dirty) {
                replaceScriptTreesSafe(trees, 'global');
            }
        }

        if (applyBg && binding?.background) {
            applyBackground(binding.background);
        }

        if (binding) {
            const extras = [];
            if (targetIds.size > 0) extras.push(`${targetIds.size} 个绑定脚本`);
            if (applyBg && binding.background) extras.push(`背景「${binding.background}」`);
            if (extras.length > 0) {
                notify(`已联动主题「${themeName}」：${extras.join(' + ')}`, 'success');
            }
        } else if (changedCount > 0) {
            notify(`已切换至「${themeName}」，自动关闭了 ${changedCount} 个其他主题专属脚本`, 'info');
        }
    }

    /**
     * 一键应用完整绑定方案（主题 + 脚本 + 背景）
     */
    function applyFullBinding(binding) {
        if (!binding) return;
        isApplying = true;
        try {
            if (binding.theme) {
                applyThemeByName(binding.theme);
            }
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

        const matched = settings.bindings.find(
            b => Array.isArray(b.characters) && b.characters.includes(avatar)
        );
        if (matched) {
            applyFullBinding(matched);
        }
    }

    // ==================== 分组管理核心操作 ====================

    function moveScriptsToFolder(targetType, scriptIds, destFolderId) {
        const idSet = new Set(scriptIds);
        if (idSet.size === 0) return false;

        const trees = getScriptTreesSafe(targetType);
        const extracted = [];

        // 1. 从原位置取出所有被移动的脚本（保留完整对象和状态）
        const nextTrees = [];
        for (const item of trees) {
            if (item.type === 'folder') {
                const remain = [];
                for (const sub of (item.scripts || [])) {
                    if (idSet.has(sub.id)) {
                        extracted.push(sub);
                    } else {
                        remain.push(sub);
                    }
                }
                item.scripts = remain;
                nextTrees.push(item);
            } else {
                if (idSet.has(item.id)) {
                    extracted.push(item);
                } else {
                    nextTrees.push(item);
                }
            }
        }

        if (extracted.length === 0) return false;

        // 2. 放入目标分组或顶层未分组
        if (!destFolderId || destFolderId === '__ROOT__') {
            nextTrees.push(...extracted);
        } else {
            const folder = nextTrees.find(x => x.type === 'folder' && x.id === destFolderId);
            if (!folder) return false;
            folder.scripts = [...(folder.scripts || []), ...extracted];
        }

        return replaceScriptTreesSafe(nextTrees, targetType);
    }

    function createFolder(targetType, name, color = FOLDER_COLORS[0], initialScriptIds = []) {
        const cleanName = String(name || '').trim();
        if (!cleanName) return null;

        const trees = getScriptTreesSafe(targetType);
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
            moveScriptsToFolder(targetType, initialScriptIds, newFolder.id);
        }
        return newFolder;
    }

    function renameFolder(targetType, folderId, newName, newColor) {
        const trees = getScriptTreesSafe(targetType);
        const folder = trees.find(x => x.type === 'folder' && x.id === folderId);
        if (!folder) return false;
        if (newName && newName.trim()) folder.name = newName.trim();
        if (newColor) folder.color = newColor;
        return replaceScriptTreesSafe(trees, targetType);
    }

    function dissolveFolder(targetType, folderId) {
        const trees = getScriptTreesSafe(targetType);
        const idx = trees.findIndex(x => x.type === 'folder' && x.id === folderId);
        if (idx === -1) return false;
        const folder = trees[idx];
        const children = Array.isArray(folder.scripts) ? folder.scripts : [];
        trees.splice(idx, 1, ...children);
        return replaceScriptTreesSafe(trees, targetType);
    }

    function toggleItemEnabled(targetType, id, enabled) {
        const trees = getScriptTreesSafe(targetType);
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
        if (changed) {
            return replaceScriptTreesSafe(trees, targetType);
        }
        return false;
    }

    function batchToggleScripts(targetType, scriptIds, enabled) {
        const idSet = new Set(scriptIds);
        const trees = getScriptTreesSafe(targetType);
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
        if (changed) {
            return replaceScriptTreesSafe(trees, targetType);
        }
        return false;
    }

    /**
     * 一键按美化主题绑定自动分组（仅针对 global 脚本）
     */
    function autoGroupByThemeBindings() {
        const settings = getSettings();
        if (!settings.bindings.length) {
            notify('还没有创建任何主题捆绑规则哦', 'warning');
            return;
        }
        const trees = getScriptTreesSafe('global');
        const index = indexScriptTrees(trees);
        let movedTotal = 0;

        for (let i = 0; i < settings.bindings.length; i++) {
            const b = settings.bindings[i];
            if (!b.theme || !Array.isArray(b.scriptIds) || b.scriptIds.length === 0) continue;

            // 只把单脚本归入对应主题文件夹
            const scriptIdsToMove = b.scriptIds.filter(id => index.get(id)?.kind === 'script');
            if (scriptIdsToMove.length === 0) continue;

            const folderName = `🎨 ${b.theme}`;
            const curTrees = getScriptTreesSafe('global');
            let folder = curTrees.find(x => x.type === 'folder' && x.name === folderName);
            if (!folder) {
                folder = createFolder('global', folderName, FOLDER_COLORS[i % FOLDER_COLORS.length]);
            }
            if (folder && moveScriptsToFolder('global', scriptIdsToMove, folder.id)) {
                movedTotal += scriptIdsToMove.length;
            }
        }

        if (movedTotal > 0) {
            notify(`已按主题自动整理 ${movedTotal} 个脚本到原生文件夹！`, 'success');
        } else {
            notify('没有需要自动归类的绑定脚本', 'info');
        }
    }

    /**
     * 反向查询某个脚本被哪些主题绑定了（用于在分组列表里显示主题徽章）
     */
    function getThemesForScript(scriptId, parentFolderId = null) {
        const settings = getSettings();
        const themes = [];
        for (const b of settings.bindings) {
            const ids = b.scriptIds || [];
            if (ids.includes(scriptId) || (parentFolderId && ids.includes(parentFolderId))) {
                themes.push(b.theme);
            }
        }
        return themes;
    }

    // ==================== UI 渲染：弹窗与三大标签页 ====================

    async function openModal(defaultTab = null) {
        if (defaultTab) modalState.activeTab = defaultTab;
        modalState.isOpen = true;
        await fetchAllBackgrounds();
        renderModal();
    }

    function closeModal() {
        modalState.isOpen = false;
        modalState.editingBindingId = null;
        modalState.selectedScriptIds.clear();
        modalState.batchMode = false;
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
                    </div>
                </div>
            `);
            $('body').append($overlay);

            $overlay.on('click', function (e) {
                if (e.target === this) closeModal();
            });
            $overlay.on('click', '#tsb-close-btn', closeModal);
            $overlay.on('click', '.tsb-tab', function () {
                modalState.activeTab = $(this).data('tab');
                modalState.editingBindingId = null;
                renderModal();
            });
        }

        $overlay.find('.tsb-tab').removeClass('active');
        $overlay.find(`.tsb-tab[data-tab="${modalState.activeTab}"]`).addClass('active');

        const $body = $('#tsb-modal-body');
        if (modalState.activeTab === 'bindings') {
            renderBindingsTab($body);
        } else if (modalState.activeTab === 'groups') {
            renderGroupsTab($body);
        } else {
            renderSettingsTab($body);
        }
    }

    // ---------- Tab 1: 主题捆绑 ----------

    function renderBindingsTab($body) {
        const settings = getSettings();
        const currentTheme = getCurrentTheme();
        const globalTrees = getScriptTreesSafe('global');
        const scriptIndex = indexScriptTrees(globalTrees);
        const allChars = getAllCharacters();
        const charMap = new Map(allChars.map(c => [c.avatar, c.name]));

        let html = `
            <div class="tsb-toolbar">
                <button type="button" class="tsb-btn-primary" id="tsb-add-binding-btn">
                    <i class="fa-solid fa-plus"></i> 新建捆绑
                </button>
                <button type="button" class="tsb-btn" id="tsb-capture-current-btn" title="抓取当前主题、已开启的全局脚本、当前背景和当前角色">
                    <i class="fa-solid fa-wand-magic-sparkles"></i> 一键抓取当前状态
                </button>
                <span class="tsb-hint" style="margin-left:auto;">
                    当前主题：<strong>${escapeHtml(currentTheme || '未知')}</strong>
                </span>
            </div>
        `;

        if (!isTavernHelperReady()) {
            html += `<div class="tsb-card" style="border-color:#ffda6a;"><i class="fa-solid fa-triangle-exclamation"></i> 未检测到酒馆助手 (JS-Slash-Runner) API，请确认已启用酒馆助手扩展。</div>`;
        }

        if (modalState.editingBindingId) {
            html += renderBindingEditorHtml(modalState.editingBindingId);
        }

        if (settings.bindings.length === 0) {
            html += `
                <div class="tsb-empty">
                    <p>还没有任何美化主题捆绑规则～</p>
                    <p>点击上方「新建捆绑」或「一键抓取当前状态」，把你的美化和酒馆助手脚本绑在一起吧！</p>
                </div>
            `;
        } else {
            for (const b of settings.bindings) {
                const isCurrent = b.theme === currentTheme;
                const scriptBadges = (b.scriptIds || []).map(id => {
                    const entry = scriptIndex.get(id);
                    if (!entry) {
                        return `<span class="tsb-badge tsb-badge-muted"><i class="fa-solid fa-question"></i> 已删除脚本</span>`;
                    }
                    const icon = entry.kind === 'folder' ? 'fa-folder' : 'fa-code';
                    return `<span class="tsb-badge tsb-badge-accent"><i class="fa-solid ${icon}"></i> ${escapeHtml(entry.item.name || '未命名')}</span>`;
                }).join('');

                const bgBadge = b.background
                    ? `<span class="tsb-badge"><i class="fa-solid fa-image"></i> 背景：${escapeHtml(b.background)}</span>`
                    : '';

                const charBadges = (b.characters || []).map(av => {
                    const cname = charMap.get(av) || av;
                    return `<span class="tsb-badge"><i class="fa-solid fa-user"></i> ${escapeHtml(cname)}</span>`;
                }).join('');

                html += `
                    <div class="tsb-card ${isCurrent ? 'is-current' : ''}" data-binding-id="${escapeHtml(b.id)}">
                        <div class="tsb-card-header">
                            <div class="tsb-card-title">
                                <i class="fa-solid fa-palette"></i>
                                <span>${escapeHtml(b.theme)}</span>
                                ${isCurrent ? '<span class="tsb-badge tsb-badge-accent">当前使用中</span>' : ''}
                            </div>
                            <div class="tsb-inline-row">
                                <button type="button" class="tsb-btn-primary tsb-btn-sm tsb-apply-binding-btn" data-id="${escapeHtml(b.id)}">
                                    <i class="fa-solid fa-play"></i> 立即应用
                                </button>
                                <button type="button" class="tsb-btn tsb-btn-sm tsb-edit-binding-btn" data-id="${escapeHtml(b.id)}">
                                    <i class="fa-solid fa-pen"></i> 编辑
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
            }
        }

        $body.html(html);

        // 事件绑定
        $body.find('#tsb-add-binding-btn').on('click', () => {
            modalState.editingBindingId = 'NEW';
            renderModal();
        });

        $body.find('#tsb-capture-current-btn').on('click', () => {
            const theme = getCurrentTheme();
            if (!theme) {
                notify('未能获取到当前主题名称', 'warning');
                return;
            }
            const curScripts = getCurrentlyEnabledGlobalScriptIds();
            const curBg = getCurrentBackground();
            const curChar = getCurrentCharacterAvatar();

            const existing = settings.bindings.find(b => b.theme === theme);
            if (existing) {
                existing.scriptIds = curScripts;
                if (curBg) existing.background = curBg;
                if (curChar && !existing.characters.includes(curChar)) {
                    existing.characters.push(curChar);
                }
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
                    note: '',
                };
                settings.bindings.unshift(newB);
                modalState.editingBindingId = newB.id;
                saveSettings();
                notify(`已抓取主题「${theme}」及 ${curScripts.length} 个已启用脚本，请按需取消勾选通用脚本！`, 'success');
            }
            renderModal();
        });

        $body.find('.tsb-apply-binding-btn').on('click', function () {
            const id = $(this).data('id');
            const b = settings.bindings.find(x => x.id === id);
            if (b) {
                applyFullBinding(b);
                renderModal();
            }
        });

        $body.find('.tsb-edit-binding-btn').on('click', function () {
            modalState.editingBindingId = $(this).data('id');
            renderModal();
        });

        $body.find('.tsb-del-binding-btn').on('click', function () {
            const id = $(this).data('id');
            const b = settings.bindings.find(x => x.id === id);
            if (!b) return;
            if (!confirm(`确定删除主题「${b.theme}」的捆绑规则吗？（不会删除主题和脚本本身）`)) return;
            settings.bindings = settings.bindings.filter(x => x.id !== id);
            if (modalState.editingBindingId === id) modalState.editingBindingId = null;
            saveSettings();
            renderModal();
        });

        bindBindingEditorEvents($body);
    }

    function renderBindingEditorHtml(editingId) {
        const settings = getSettings();
        const isNew = editingId === 'NEW';
        const binding = isNew
            ? { id: '', theme: getCurrentTheme(), scriptIds: [], background: '', characters: [], note: '' }
            : (settings.bindings.find(b => b.id === editingId) || { id: '', theme: '', scriptIds: [], background: '', characters: [], note: '' });

        const themes = getAllThemes();
        const globalTrees = getScriptTreesSafe('global');
        const allChars = getAllCharacters();
        const selectedScripts = new Set(binding.scriptIds || []);
        const selectedChars = new Set(binding.characters || []);

        const themeOptions = themes.map(t =>
            `<option value="${escapeHtml(t)}" ${t === binding.theme ? 'selected' : ''}>${escapeHtml(t)}</option>`
        ).join('');

        const bgOptions = `<option value="">（不修改背景）</option>` + cachedBackgrounds.map(bg =>
            `<option value="${escapeHtml(bg)}" ${bg === binding.background ? 'selected' : ''}>${escapeHtml(bg)}</option>`
        ).join('');

        // 构建脚本选择列表（含分组层级展示）
        let scriptChecklistHtml = '';
        if (globalTrees.length === 0) {
            scriptChecklistHtml = `<div class="tsb-hint" style="padding:8px;">当前没有可用的酒馆助手全局脚本</div>`;
        } else {
            for (const item of globalTrees) {
                if (item.type === 'folder') {
                    const folderChecked = selectedScripts.has(item.id) ? 'checked' : '';
                    scriptChecklistHtml += `
                        <label class="tsb-check-item" data-search="${escapeHtml((item.name || '').toLowerCase())}">
                            <input type="checkbox" class="tsb-ed-script-cb" value="${escapeHtml(item.id)}" ${folderChecked}>
                            <i class="fa-solid fa-folder" style="color:${escapeHtml(item.color || '#6ea8fe')};"></i>
                            <strong>${escapeHtml(item.name || '未命名分组')}</strong>
                            <span class="tsb-hint">（整组 ${(item.scripts || []).length} 个）</span>
                        </label>
                    `;
                    for (const sub of (item.scripts || [])) {
                        const subChecked = selectedScripts.has(sub.id) ? 'checked' : '';
                        scriptChecklistHtml += `
                            <label class="tsb-check-item" style="padding-left:24px;" data-search="${escapeHtml((sub.name || '').toLowerCase())}">
                                <input type="checkbox" class="tsb-ed-script-cb" value="${escapeHtml(sub.id)}" ${subChecked}>
                                <i class="fa-solid fa-code" style="opacity:0.7;"></i>
                                <span>${escapeHtml(sub.name || '未命名脚本')}</span>
                            </label>
                        `;
                    }
                } else {
                    const checked = selectedScripts.has(item.id) ? 'checked' : '';
                    scriptChecklistHtml += `
                        <label class="tsb-check-item" data-search="${escapeHtml((item.name || '').toLowerCase())}">
                            <input type="checkbox" class="tsb-ed-script-cb" value="${escapeHtml(item.id)}" ${checked}>
                            <i class="fa-solid fa-code" style="opacity:0.7;"></i>
                            <span>${escapeHtml(item.name || '未命名脚本')}</span>
                        </label>
                    `;
                }
            }
        }

        // 构建角色选择列表
        let charChecklistHtml = '';
        if (allChars.length === 0) {
            charChecklistHtml = `<div class="tsb-hint" style="padding:8px;">暂无角色卡</div>`;
        } else {
            for (const c of allChars) {
                const checked = selectedChars.has(c.avatar) ? 'checked' : '';
                charChecklistHtml += `
                    <label class="tsb-check-item" data-search="${escapeHtml(c.name.toLowerCase())}">
                        <input type="checkbox" class="tsb-ed-char-cb" value="${escapeHtml(c.avatar)}" ${checked}>
                        <span>${escapeHtml(c.name)}</span>
                    </label>
                `;
            }
        }

        return `
            <div class="tsb-form-section" id="tsb-binding-editor">
                <div class="tsb-card-title" style="margin-bottom:10px;">
                    <i class="fa-solid fa-pen-to-square"></i>
                    <span>${isNew ? '新建主题捆绑' : '编辑主题捆绑'}</span>
                </div>

                <div class="tsb-field">
                    <label>1. 选择美化主题（必选）</label>
                    <select class="tsb-select" id="tsb-ed-theme">${themeOptions}</select>
                </div>

                <div class="tsb-field">
                    <label>2. 捆绑酒馆助手全局脚本 / 分组（可多选）</label>
                    <input type="text" class="tsb-input" id="tsb-ed-script-filter" placeholder="搜索脚本名...">
                    <div class="tsb-checklist" id="tsb-ed-script-list">${scriptChecklistHtml}</div>
                </div>

                <div class="tsb-field">
                    <label>3. 捆绑背景图（可选）</label>
                    <select class="tsb-select" id="tsb-ed-bg">${bgOptions}</select>
                </div>

                <div class="tsb-field">
                    <label>4. 捆绑角色卡（可选：切到该角色时自动套用本美化与脚本）</label>
                    <input type="text" class="tsb-input" id="tsb-ed-char-filter" placeholder="搜索角色名...">
                    <div class="tsb-checklist" id="tsb-ed-char-list">${charChecklistHtml}</div>
                </div>

                <div class="tsb-field">
                    <label>备注（可选）</label>
                    <input type="text" class="tsb-input" id="tsb-ed-note" value="${escapeHtml(binding.note || '')}" placeholder="例如：暗黑玻璃拟态美化配套脚本">
                </div>

                <div class="tsb-inline-row" style="justify-content:flex-end; margin-top:8px;">
                    <button type="button" class="tsb-btn" id="tsb-ed-cancel">取消</button>
                    <button type="button" class="tsb-btn-primary" id="tsb-ed-save">
                        <i class="fa-solid fa-floppy-disk"></i> 保存捆绑
                    </button>
                </div>
            </div>
        `;
    }

    function bindBindingEditorEvents($body) {
        const $ed = $body.find('#tsb-binding-editor');
        if (!$ed.length) return;

        $ed.find('#tsb-ed-script-filter').on('input', function () {
            const q = String($(this).val() || '').trim().toLowerCase();
            $ed.find('#tsb-ed-script-list .tsb-check-item').each(function () {
                const text = String($(this).data('search') || '');
                $(this).toggle(!q || text.includes(q));
            });
        });

        $ed.find('#tsb-ed-char-filter').on('input', function () {
            const q = String($(this).val() || '').trim().toLowerCase();
            $ed.find('#tsb-ed-char-list .tsb-check-item').each(function () {
                const text = String($(this).data('search') || '');
                $(this).toggle(!q || text.includes(q));
            });
        });

        $ed.find('#tsb-ed-cancel').on('click', () => {
            modalState.editingBindingId = null;
            renderModal();
        });

        $ed.find('#tsb-ed-save').on('click', () => {
            const settings = getSettings();
            const theme = String($ed.find('#tsb-ed-theme').val() || '').trim();
            if (!theme) {
                notify('请选择一个美化主题', 'warning');
                return;
            }
            const scriptIds = $ed.find('.tsb-ed-script-cb:checked').toArray().map(el => el.value);
            const background = String($ed.find('#tsb-ed-bg').val() || '');
            const characters = $ed.find('.tsb-ed-char-cb:checked').toArray().map(el => el.value);
            const note = String($ed.find('#tsb-ed-note').val() || '').trim();

            if (modalState.editingBindingId === 'NEW') {
                const dup = settings.bindings.find(b => b.theme === theme);
                if (dup) {
                    if (!confirm(`主题「${theme}」已有捆绑规则，是否覆盖它？`)) return;
                    dup.scriptIds = scriptIds;
                    dup.background = background;
                    dup.characters = characters;
                    dup.note = note;
                } else {
                    settings.bindings.unshift({
                        id: uuid(),
                        theme,
                        scriptIds,
                        background,
                        characters,
                        note,
                    });
                }
            } else {
                const existing = settings.bindings.find(b => b.id === modalState.editingBindingId);
                if (existing) {
                    existing.theme = theme;
                    existing.scriptIds = scriptIds;
                    existing.background = background;
                    existing.characters = characters;
                    existing.note = note;
                }
            }

            saveSettings();
            modalState.editingBindingId = null;
            notify(`已保存主题「${theme}」的捆绑规则`, 'success');
            renderModal();
        });
    }

    // ---------- Tab 2: 脚本分组 ----------

    function renderGroupsTab($body) {
        if (!isTavernHelperReady()) {
            $body.html(`<div class="tsb-empty">未检测到酒馆助手 (JS-Slash-Runner)，请先启用酒馆助手后再管理脚本分组。</div>`);
            return;
        }

        const target = modalState.groupTarget;
        const trees = getScriptTreesSafe(target);
        const folders = trees.filter(x => x.type === 'folder');
        const rootScripts = trees.filter(x => x.type !== 'folder');
        const q = modalState.searchQuery.trim().toLowerCase();

        const matchScript = (s) => {
            if (modalState.filterMode === 'enabled' && !s.enabled) return false;
            if (!q) return true;
            return (s.name || '').toLowerCase().includes(q) || (s.info || '').toLowerCase().includes(q);
        };

        let html = `
            <div class="tsb-toolbar">
                <select class="tsb-select" id="tsb-grp-target" title="选择要整理的酒馆助手脚本库">
                    <option value="global" ${target === 'global' ? 'selected' : ''}>全局脚本</option>
                    <option value="character" ${target === 'character' ? 'selected' : ''}>当前角色脚本</option>
                    <option value="preset" ${target === 'preset' ? 'selected' : ''}>当前预设脚本</option>
                </select>
                <div class="tsb-search-wrap">
                    <i class="fa-solid fa-magnifying-glass"></i>
                    <input type="text" class="tsb-input" id="tsb-grp-search" value="${escapeHtml(modalState.searchQuery)}" placeholder="搜脚本名或说明...">
                </div>
                <select class="tsb-select" id="tsb-grp-filter">
                    <option value="all" ${modalState.filterMode === 'all' ? 'selected' : ''}>全部</option>
                    <option value="enabled" ${modalState.filterMode === 'enabled' ? 'selected' : ''}>仅已启用</option>
                    <option value="ungrouped" ${modalState.filterMode === 'ungrouped' ? 'selected' : ''}>仅未分组</option>
                </select>
            </div>

            <div class="tsb-toolbar">
                <button type="button" class="tsb-btn-primary tsb-btn-sm" id="tsb-new-folder-btn">
                    <i class="fa-solid fa-folder-plus"></i> 新建分组
                </button>
                <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-toggle-batch-btn">
                    <i class="fa-solid fa-list-check"></i> ${modalState.batchMode ? '退出批量整理' : '批量整理模式'}
                </button>
                ${target === 'global' ? `
                    <button type="button" class="tsb-btn tsb-btn-sm" id="tsb-auto-group-btn" title="将已绑定给美化主题的脚本自动归入对应的主题文件夹">
                        <i class="fa-solid fa-wand-sparkles"></i> 一键按主题归组
                    </button>
                ` : ''}
                <span class="tsb-hint" style="margin-left:auto;">
                    直接同步酒馆助手原生文件夹
                </span>
            </div>
        `;

        const folderSelectOptions = (currentFolderId) => {
            let opts = `<option value="__ROOT__" ${!currentFolderId ? 'selected' : ''}>未分组</option>`;
            for (const f of folders) {
                opts += `<option value="${escapeHtml(f.id)}" ${f.id === currentFolderId ? 'selected' : ''}>📁 ${escapeHtml(f.name || '未命名')}</option>`;
            }
            return opts;
        };

        const renderScriptRow = (s, parentFolderId = null) => {
            const boundThemes = target === 'global' ? getThemesForScript(s.id, parentFolderId) : [];
            const themeBadges = boundThemes.map(t =>
                `<span class="tsb-badge tsb-badge-accent"><i class="fa-solid fa-palette"></i> ${escapeHtml(t)}</span>`
            ).join('');
            const checked = modalState.selectedScriptIds.has(s.id) ? 'checked' : '';
            const shortInfo = (s.info || '').replace(/<[^>]+>/g, '').trim();

            return `
                <div class="tsb-script-row">
                    <div class="tsb-script-main">
                        ${modalState.batchMode ? `<input type="checkbox" class="tsb-batch-cb" value="${escapeHtml(s.id)}" ${checked}>` : ''}
                        <div class="tsb-script-meta">
                            <div class="tsb-script-name">
                                ${escapeHtml(s.name || '未命名脚本')}
                                ${themeBadges}
                            </div>
                            ${shortInfo ? `<div class="tsb-script-desc" title="${escapeHtml(shortInfo)}">${escapeHtml(shortInfo)}</div>` : ''}
                        </div>
                    </div>
                    <div class="tsb-script-ctrl">
                        <select class="tsb-select tsb-move-single" data-script-id="${escapeHtml(s.id)}" style="padding:3px 6px; font-size:12px; max-width:130px;">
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

        // 1. 渲染分组（仅未分组筛选时隐藏）
        if (modalState.filterMode !== 'ungrouped') {
            for (const f of folders) {
                const folderNameMatches = q && (f.name || '').toLowerCase().includes(q);
                const visibleScripts = (f.scripts || []).filter(s => folderNameMatches || matchScript(s));
                if (q && !folderNameMatches && visibleScripts.length === 0) continue;
                if (modalState.filterMode === 'enabled' && !f.enabled && visibleScripts.length === 0) continue;

                const isCollapsed = modalState.collapsedFolders.has(f.id) && !q;
                const enabledSubCount = (f.scripts || []).filter(s => s.enabled).length;

                html += `
                    <div class="tsb-folder-block" data-folder-id="${escapeHtml(f.id)}">
                        <div class="tsb-folder-head">
                            <div class="tsb-folder-left tsb-folder-toggle-collapse" data-folder-id="${escapeHtml(f.id)}">
                                <i class="fa-solid ${isCollapsed ? 'fa-chevron-right' : 'fa-chevron-down'}" style="font-size:11px; opacity:0.7;"></i>
                                <span class="tsb-folder-color-dot" style="background:${escapeHtml(f.color || '#6ea8fe')};"></span>
                                <span class="tsb-folder-name">${escapeHtml(f.name || '未命名分组')}</span>
                                <span class="tsb-badge tsb-badge-muted">${enabledSubCount}/${(f.scripts || []).length}</span>
                            </div>
                            <div class="tsb-folder-actions">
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

        // 2. 渲染未分组脚本
        const visibleRoot = rootScripts.filter(matchScript);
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

        // 3. 批量操作悬浮条
        if (modalState.batchMode) {
            html += `
                <div class="tsb-batch-bar">
                    <span>已选 <strong>${modalState.selectedScriptIds.size}</strong> 个脚本</span>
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

        $body.html(html);

        // 绑定事件
        $body.find('#tsb-grp-target').on('change', function () {
            modalState.groupTarget = String($(this).val());
            modalState.selectedScriptIds.clear();
            renderModal();
        });

        $body.find('#tsb-grp-search').on('input', function () {
            modalState.searchQuery = String($(this).val() || '');
            // 保持输入框焦点
            const pos = this.selectionStart;
            renderGroupsTab($body);
            const input = $body.find('#tsb-grp-search').get(0);
            if (input) {
                input.focus();
                input.setSelectionRange(pos, pos);
            }
        });

        $body.find('#tsb-grp-filter').on('change', function () {
            modalState.filterMode = String($(this).val());
            renderModal();
        });

        $body.find('#tsb-new-folder-btn').on('click', () => {
            const name = prompt('请输入新分组名称（例如：美化配套、状态栏、工具脚本）：');
            if (!name || !name.trim()) return;
            const color = FOLDER_COLORS[folders.length % FOLDER_COLORS.length];
            if (createFolder(target, name.trim(), color)) {
                notify(`已创建分组「${name.trim()}」`, 'success');
                renderModal();
            }
        });

        $body.find('#tsb-toggle-batch-btn').on('click', () => {
            modalState.batchMode = !modalState.batchMode;
            if (!modalState.batchMode) modalState.selectedScriptIds.clear();
            renderModal();
        });

        $body.find('#tsb-auto-group-btn').on('click', () => {
            autoGroupByThemeBindings();
            renderModal();
        });

        $body.find('.tsb-folder-toggle-collapse').on('click', function () {
            const fid = $(this).data('folder-id');
            if (modalState.collapsedFolders.has(fid)) {
                modalState.collapsedFolders.delete(fid);
            } else {
                modalState.collapsedFolders.add(fid);
            }
            renderModal();
        });

        $body.find('.tsb-rename-folder-btn').on('click', function (e) {
            e.stopPropagation();
            const fid = $(this).data('folder-id');
            const f = folders.find(x => x.id === fid);
            if (!f) return;
            const newName = prompt('修改分组名称：', f.name || '');
            if (newName === null) return;
            const nextColor = FOLDER_COLORS[(FOLDER_COLORS.indexOf(f.color) + 1) % FOLDER_COLORS.length];
            const changeColor = confirm('是否顺便切换一下分组标记颜色？\n点“确定”换色，点“取消”保持原色。');
            if (renameFolder(target, fid, newName, changeColor ? nextColor : f.color)) {
                renderModal();
            }
        });

        $body.find('.tsb-dissolve-folder-btn').on('click', function (e) {
            e.stopPropagation();
            const fid = $(this).data('folder-id');
            const f = folders.find(x => x.id === fid);
            if (!f) return;
            if (!confirm(`确定解散分组「${f.name}」吗？\n分组内的 ${(f.scripts || []).length} 个脚本会被安全放回“未分组”，不会被删除。`)) return;
            if (dissolveFolder(target, fid)) {
                notify(`已解散分组「${f.name}」`, 'info');
                renderModal();
            }
        });

        $body.find('.tsb-toggle-item').on('change', function () {
            const id = $(this).data('id');
            const checked = $(this).is(':checked');
            toggleItemEnabled(target, id, checked);
            renderModal();
        });

        $body.find('.tsb-move-single').on('change', function () {
            const sid = $(this).data('script-id');
            const dest = String($(this).val());
            if (moveScriptsToFolder(target, [sid], dest)) {
                renderModal();
            }
        });

        $body.find('.tsb-batch-cb').on('change', function () {
            const sid = this.value;
            if (this.checked) modalState.selectedScriptIds.add(sid);
            else modalState.selectedScriptIds.delete(sid);
            renderModal();
        });

        $body.find('#tsb-batch-move-btn').on('click', () => {
            if (modalState.selectedScriptIds.size === 0) {
                notify('请先勾选至少一个脚本', 'warning');
                return;
            }
            const dest = String($body.find('#tsb-batch-dest').val());
            if (moveScriptsToFolder(target, Array.from(modalState.selectedScriptIds), dest)) {
                notify(`已移动 ${modalState.selectedScriptIds.size} 个脚本`, 'success');
                modalState.selectedScriptIds.clear();
                renderModal();
            }
        });

        $body.find('#tsb-batch-new-folder-btn').on('click', () => {
            if (modalState.selectedScriptIds.size === 0) {
                notify('请先勾选至少一个脚本', 'warning');
                return;
            }
            const name = prompt('请输入新分组名称：');
            if (!name || !name.trim()) return;
            const color = FOLDER_COLORS[folders.length % FOLDER_COLORS.length];
            if (createFolder(target, name.trim(), color, Array.from(modalState.selectedScriptIds))) {
                notify(`已新建分组「${name.trim()}」并移入 ${modalState.selectedScriptIds.size} 个脚本`, 'success');
                modalState.selectedScriptIds.clear();
                renderModal();
            }
        });

        $body.find('#tsb-batch-on-btn').on('click', () => {
            if (modalState.selectedScriptIds.size === 0) return;
            batchToggleScripts(target, Array.from(modalState.selectedScriptIds), true);
            renderModal();
        });

        $body.find('#tsb-batch-off-btn').on('click', () => {
            if (modalState.selectedScriptIds.size === 0) return;
            batchToggleScripts(target, Array.from(modalState.selectedScriptIds), false);
            renderModal();
        });
    }

    // ---------- Tab 3: 联动设置 ----------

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
                    <strong>独占美化脚本（推荐开启）</strong>
                    <div class="tsb-hint">切换主题时，自动关闭“其他主题捆绑过”的专属脚本，防止不同美化互相冲突；未在任何捆绑中出现过的通用脚本不受影响。</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-exclusive" ${s.exclusiveScripts ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>切换角色时自动切换对应美化与脚本</strong>
                    <div class="tsb-hint">如果你在捆绑规则里给某套美化选择了特定角色，切到该角色聊天时会自动应用整套美化、脚本和背景。</div>
                </div>
                <label class="tsb-switch">
                    <input type="checkbox" id="tsb-set-autochar" ${s.autoSwitchOnChar ? 'checked' : ''}>
                    <span class="tsb-slider"></span>
                </label>
            </div>

            <div class="tsb-setting-row">
                <div>
                    <strong>切换背景时同时锁定为当前聊天背景</strong>
                    <div class="tsb-hint">默认仅修改全局背景；如果当前聊天锁定了专属背景，开启此项会直接覆盖锁定背景。</div>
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
        `);

        $body.find('#tsb-set-enabled').on('change', function () {
            s.enabled = $(this).is(':checked');
            saveSettings();
        });
        $body.find('#tsb-set-exclusive').on('change', function () {
            s.exclusiveScripts = $(this).is(':checked');
            saveSettings();
        });
        $body.find('#tsb-set-autochar').on('change', function () {
            s.autoSwitchOnChar = $(this).is(':checked');
            saveSettings();
        });
        $body.find('#tsb-set-lockbg').on('change', function () {
            s.lockBgOnChat = $(this).is(':checked');
            saveSettings();
        });
        $body.find('#tsb-set-toast').on('change', function () {
            s.showToast = $(this).is(':checked');
            saveSettings();
        });
    }

    // ==================== 扩展面板入口 & 魔棒快捷按钮 ====================

    function mountExtensionSettingsUI() {
        if ($('#tsb_settings_root').length) return;
        const container = $('#extensions_settings2').length ? $('#extensions_settings2') : $('#extensions_settings');
        if (!container.length) return;

        const html = `
            <div id="tsb_settings_root" class="extension_container">
                <div class="inline-drawer">
                    <div class="inline-drawer-toggle inline-drawer-header">
                        <b>🎨 主题脚本管家 (Theme & Script Binder)</b>
                        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                    </div>
                    <div class="inline-drawer-content" id="tsb_drawer_content">
                        <div class="tsb-inline-card">
                            <div class="tsb-hint">
                                将美化主题与酒馆助手脚本（及可选背景、角色）一键捆绑联动，并支持酒馆助手脚本批量分组整理。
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
        `;
        container.append(html);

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

    function init() {
        getSettings();
        mountExtensionSettingsUI();
        mountWandButton();

        // 监听美化主题下拉框切换
        $(document).off('change.tsb', '#themes').on('change.tsb', '#themes', onThemeDropdownChanged);

        // 监听角色/聊天切换
        const ctx = getCtx();
        if (ctx?.eventSource && ctx?.eventTypes?.CHAT_CHANGED) {
            ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, onChatChanged);
        }

        console.log('[ThemeScriptBinder] 主题脚本管家 v1.0.0 已加载');
    }

    jQuery(() => {
        const ctx = getCtx();
        if (ctx?.eventSource && ctx?.eventTypes?.APP_READY) {
            ctx.eventSource.on(ctx.eventTypes.APP_READY, init);
        }
        // 兼容热加载或 APP_READY 已触发的情况
        setTimeout(init, 600);
    });
})();

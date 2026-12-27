// ITavern-authored, commit-pinned adapter for the official SillyTavern TopInfoBar.
// It renders the unmodified official bar inside the opaque sandbox and maps only a narrow set of actions:
//   supported: list real ITavern sessions for the active character, switch session, create+switch a new session,
//              and official client-side search highlighting over a read-only mirror of the active chat.
//   unsupported and visibly disabled: rename, delete, close, chat-file manager, connection profiles.
// There is no raw host fetch, filesystem, secret, cookie or arbitrary DOM/API access. RPC is nonce-authenticated by
// the existing host bridge and validated again in StCompatWorkspace.vue against this exact adapter profile.
const PROFILE = 'topinfobar-chat-actions';
const UNSUPPORTED = {
    extensionTopBarToggleConnectionProfiles: 'connection profiles are not available in ITavern',
    extensionTopBarChatManager: 'the SillyTavern chat-file manager is not available',
    extensionTopBarRenameChat: 'renaming chats is not implemented in this slice',
    extensionTopBarDeleteChat: 'deleting chats is disabled in this slice',
    extensionTopBarCloseChat: 'closing chats is not supported in ITavern',
};
const SUPPORTED_ICONS = ['extensionTopBarToggleSidebar', 'extensionTopBarNewChat'];

function createScopedQuery() {
    function query(input) {
        let nodes = [];
        if (input instanceof Node) nodes = [input];
        else if (input && input.__stQuery) return input;
        else if (typeof input === 'string') nodes = Array.from(document.querySelectorAll(input));
        return make(nodes, null);
    }
    function make(nodes, previous) {
        const collection = Object.create(query.fn);
        collection.__stQuery = true;
        collection.length = nodes.length;
        collection.prevObject = previous;
        nodes.forEach((node, index) => { collection[index] = node; });
        return collection;
    }
    query.fn = {};
    query.fn.find = function find(selector) {
        const found = [];
        for (let i = 0; i < this.length; i += 1) found.push(...this[i].querySelectorAll(selector));
        return make(Array.from(new Set(found)), this);
    };
    query.fn.each = function each(callback) {
        for (let i = 0; i < this.length; i += 1) callback.call(this[i], i, this[i]);
        return this;
    };
    query.fn.end = function end() { return this.prevObject || make([], null); };
    query.grep = (items, callback) => Array.prototype.filter.call(items, (item, index) => callback(item, index));
    query.map = (items, callback) => Array.prototype.map.call(items, (item, index) => callback(item, index));
    query.extend = function extend(...args) {
        if (args.length === 1 && args[0] && typeof args[0] === 'object') {
            Object.assign(query, args[0]);
            return query;
        }
        const target = args[0] && typeof args[0] === 'object' ? args[0] : {};
        for (const source of args.slice(1)) if (source && typeof source === 'object') Object.assign(target, source);
        return target;
    };
    return query;
}

function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

export async function install({ extensionId, profile } = {}) {
    if (profile !== PROFILE) throw new Error('TopInfoBar adapter refuses unsupported profile: ' + String(profile));
    if (typeof extensionId !== 'string' || !/^st-[a-z0-9-]+$/.test(extensionId)) throw new Error('invalid extension id for TopInfoBar adapter');
    const api = globalThis.SillyTavern;
    const ctx = api && typeof api.getContext === 'function' ? api.getContext() : null;
    const bridge = globalThis.__ITA_ST_COMPAT_RPC__;
    if (!ctx || !bridge || typeof bridge.call !== 'function') throw new Error('TopInfoBar adapter requires the frame-local bridge RPC');

    const state = {
        profile: PROFILE,
        mode: 'experimental-chat-actions',
        extensionId,
        labels: {},
        chats: [],
        mirrorMessages: 0,
        rpcCalls: [],
        unsupportedIcons: [],
        supportedIcons: [],
        newChatClicks: 0,
        gateApplied: false,
        lastRpcError: '',
        supportedActions: ['chats.list', 'chats.open', 'chats.create'],
    };
    Object.defineProperty(window, '__ITA_ST_COMPAT_ADAPTER__', { value: state, configurable: true, enumerable: true });

    async function rpc(action, payload) {
        if (!state.supportedActions.includes(action)) throw new Error('TopInfoBar adapter action is not allowed: ' + action);
        state.rpcCalls.push(action);
        try {
            const result = await bridge.call(action, payload || {});
            if (result && Array.isArray(result.chats)) rememberChats(result.chats);
            if (result && result.chatId && result.label) state.labels[result.chatId] = result.label;
            return result;
        } catch (error) {
            state.lastRpcError = String(error && error.message || error).slice(0, 200);
            throw error;
        }
    }
    function rememberChats(chats) {
        state.chats = chats.map((chat) => ({ ...chat }));
        for (const chat of chats) if (chat && chat.id && chat.label) state.labels[chat.id] = chat.label;
    }

    // Initial safe read: lets the official bar show the active ITavern session's title and own chat list.
    const initial = await rpc('chats.list', {});
    rememberChats(Array.isArray(initial.chats) ? initial.chats : []);

    // Small scoped jQuery-shaped object. The official bar only needs the local highlight plugin's wrapper subset.
    const query = createScopedQuery();
    window.$ = query;
    window.jQuery = query;

    // The official extension reads the active "chat file" through getCurrentChatId; present the ITavern session label.
    ctx.getCurrentChatId = () => state.labels[ctx.chatId] || ctx.chatId || '';
    ctx.openCharacterChat = async (label) => {
        const result = await rpc('chats.open', { chatId: String(label || '') });
        return result && result.ok === true;
    };
    ctx.openGroupChat = async () => false;
    // Rename/delete controls are disabled; these fail-closed stubs guarantee no prompt/action can run if called directly.
    ctx.Popup = { show: { input: async () => null, confirm: async () => false } };
    ctx.executeSlashCommandsWithOptions = async () => { throw new Error('TopInfoBar adapter: slash commands are not available'); };

    // Official code makes two narrow same-origin requests during init/chat-name population. Synthesize only those
    // exact endpoints from the host RPC; every other URL still uses the browser's native fetch unchanged.
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async function scopedFetch(input, init) {
        const url = typeof input === 'string' ? input : input && input.url ? input.url : '';
        const method = String(init && init.method || 'GET').toUpperCase();
        if (url === '/csrf-token') return jsonResponse({ token: '' });
        if (url === '/api/characters/chats' && method === 'POST') {
            try {
                const result = await rpc('chats.list', {});
                return jsonResponse((result.chats || []).map((chat) => ({ file_name: chat.label })));
            } catch {
                return jsonResponse([], 503);
            }
        }
        return nativeFetch(input, init);
    };

    // Minimal inert ST-shaped targets the official module reads before it builds its own bar/sidebar.
    if (!document.getElementById('movingDivs')) {
        const moving = document.createElement('div');
        moving.id = 'movingDivs';
        document.body.appendChild(moving);
    }
    if (!document.getElementById('generic_draggable_template')) {
        const draggableTemplate = document.createElement('template');
        draggableTemplate.id = 'generic_draggable_template';
        draggableTemplate.innerHTML = '<div class="draggable"><div class="dragClose" title="Close sidebar"></div></div>';
        document.body.appendChild(draggableTemplate);
    }
    if (!document.getElementById('rm_api_block')) {
        // Present only so the official module's profile-control wiring can attach; controls remain unsupported/disabled.
        const apiBlock = document.createElement('div');
        apiBlock.id = 'rm_api_block';
        apiBlock.hidden = true;
        apiBlock.innerHTML = '<select id="main_api"><option value="openai">OpenAI-compatible (ITavern)</option></select>';
        document.body.appendChild(apiBlock);
    }

    // Fallback glyphs/theme variables because no SillyTavern stylesheet or Font Awesome is loaded in this frame.
    const style = document.createElement('style');
    style.id = 'st-topinfobar-adapter-style';
    style.textContent = `
        body { --mainFontSize:13px; --bottomFormBlockSize:38px; --sheldWidth:920px; --SmartThemeBorderColor:#343743; --SmartThemeBlurTintColor:#20232a; --SmartThemeBlurStrength:0px; --cobalt30a:rgba(94,129,244,.25); --white30a:rgba(255,255,255,.1); --SmartThemeBodyColor:#e6e7eb; --SmartThemeShadowColor:rgba(0,0,0,.65); --shadowWidth:1; }
        #rm_api_block { display:none !important; }
        #extensionTopBar { color:#e6e7eb; align-items:center; border-color:#343743; background:#20232a; }
        #extensionTopBar .right_menu_button { display:inline-flex; align-items:center; justify-content:center; width:26px; height:26px; border-radius:6px; cursor:pointer; font-style:normal; font-size:15px; line-height:1; color:#d9dee8; user-select:none; }
        #extensionTopBar .right_menu_button:hover { background:#303644; }
        #extensionTopBarToggleSidebar::before { content:"\\2630"; }
        #extensionTopBarToggleConnectionProfiles::before { content:"\\1F50C"; }
        #extensionTopBarChatManager::before { content:"\\1F4C7"; }
        #extensionTopBarNewChat::before { content:"\\2795"; }
        #extensionTopBarRenameChat::before { content:"\\270E"; }
        #extensionTopBarDeleteChat::before { content:"\\1F5D1"; }
        #extensionTopBarCloseChat::before { content:"\\2715"; }
        #extensionTopBar .st-adapter-unsupported { opacity:.28 !important; cursor:not-allowed !important; text-decoration:line-through; }
        #extensionTopBarChatName { color:#e6e7eb; padding:4px 20px 4px 6px; border-radius:6px; background-color:#20232a; }
        #extensionTopBarSearchInput { color:#e6e7eb; background:#15161a; border:1px solid #3b4050; border-radius:6px; padding:4px 8px; outline:none; }
        #movingDivs { position:fixed; inset:0; pointer-events:none; z-index:120; }
        #movingDivs #extensionSideBar { pointer-events:auto; position:absolute; top:0; left:0; bottom:0; width:310px; flex-direction:column; background:#1b1e26; border-right:1px solid #343743; box-shadow:10px 0 28px rgba(0,0,0,.4); color:#e6e7eb; }
        #movingDivs #extensionSideBar:not(.visible) { display:none; }
        #movingDivs #extensionSideBar.visible { display:flex; }
        #movingDivs #extensionSideBar .dragClose { position:absolute; top:6px; right:8px; width:24px; height:24px; display:grid; place-items:center; border-radius:6px; cursor:pointer; color:#cfd5df; background:#2a2e38; font-size:12px; }
        #movingDivs #extensionSideBar .dragClose::before { content:"\\2715"; }
        #extensionSideBarContainer { padding:36px 8px 8px; overflow-y:auto; flex:1; display:flex; flex-direction:column; gap:4px; }
        #extensionSideBarContainer .sideBarItem { padding:7px 9px; border:1px solid #343743; border-radius:8px; background:#20232b; cursor:pointer; }
        #extensionSideBarContainer .sideBarItem:hover { background:#2a2f3a; }
        #extensionSideBarContainer .sideBarItem.selected { border-color:#d98a4b; background:#2b241d; }
        #extensionSideBarContainer .chatName { color:#f2f4f8; font-weight:600; }
        #extensionSideBarContainer .chatDate, #extensionSideBarContainer .chatStats { color:#8f98a8; font-size:10px; }
        #extensionSideBarContainer .chatMessageContainer { display:flex; justify-content:space-between; gap:8px; color:#aeb7c4; font-size:11px; }
        #extensionSideBarContainer .chatMessage { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        #extensionSideBarContainer .chatStats { display:flex; gap:6px; align-items:center; }
        #st-compat-st-dom #chat { max-height:220px; }
        #chat .mes { padding:5px 7px; border-bottom:1px solid #252833; }
        #chat .mes:last-child { border-bottom:0; }
        #chat .mes .mes_text { white-space:pre-wrap; overflow-wrap:anywhere; color:#d9dee8; font-size:12px; line-height:1.55; }
        #chat mark.highlight { background:#f5c96b; color:#1a1a1a; border-radius:3px; padding:0 1px; }
        #option_start_new_chat { display:none; }
    `;
    document.head.appendChild(style);

    // Read-only sandbox mirror of committed host chat messages. The official search box highlights these nodes locally;
    // no edits are accepted from this mirror and nothing is written back to the host chat.
    const chatElement = document.getElementById('chat');
    function renderMirror() {
        if (!chatElement) return;
        const messages = Array.isArray(ctx.chat) ? ctx.chat : [];
        const fragment = document.createDocumentFragment();
        messages.forEach((message, index) => {
            if (!message || typeof message !== 'object') return;
            const row = document.createElement('div');
            row.className = 'mes' + (message.is_user ? ' is_user' : '');
            row.setAttribute('mesid', String(index));
            const text = document.createElement('div');
            text.className = 'mes_text';
            text.textContent = String(message.mes == null ? '' : message.mes);
            row.appendChild(text);
            fragment.appendChild(row);
        });
        chatElement.replaceChildren(fragment);
        state.mirrorMessages = messages.length;
    }

    // Authored control invoked by the unmodified official "New chat" icon's existing onNewChatClick handler.
    const newChatControl = document.createElement('button');
    newChatControl.id = 'option_start_new_chat';
    newChatControl.type = 'button';
    newChatControl.hidden = true;
    newChatControl.dataset.stAdapterControl = 'topinfobar-new-chat';
    newChatControl.addEventListener('click', async () => {
        state.newChatClicks += 1;
        try {
            const result = await rpc('chats.create', {});
            if (result && result.chatId) state.labels[result.chatId] = result.label || result.chatId;
        } catch { /* state.lastRpcError captures a safe message */ }
    });
    document.body.appendChild(newChatControl);

    function applyGate() {
        if (!document.getElementById('extensionTopBar')) return false;
        const unsupportedSeen = [];
        for (const [iconId, reason] of Object.entries(UNSUPPORTED)) {
            const icon = document.getElementById(iconId);
            if (!icon) return false;
            icon.classList.add('not-in-chat', 'st-adapter-unsupported');
            icon.setAttribute('aria-disabled', 'true');
            icon.dataset.stAdapterUnsupported = reason;
            icon.title = 'Unsupported in ITavern: ' + reason;
            unsupportedSeen.push(iconId);
        }
        const supportedSeen = [];
        for (const iconId of SUPPORTED_ICONS) {
            const icon = document.getElementById(iconId);
            if (!icon) return false;
            icon.dataset.stAdapterSupported = 'true';
            supportedSeen.push(iconId);
        }
        state.unsupportedIcons = unsupportedSeen;
        state.supportedIcons = supportedSeen;
        state.gateApplied = true;
        return true;
    }

    let gateAttempts = 0;
    const gateTimer = setInterval(() => {
        gateAttempts += 1;
        if (applyGate() || gateAttempts > 120) clearInterval(gateTimer);
    }, 50);
    addEventListener('itavern-st-context-updated', () => { renderMirror(); applyGate(); });
    renderMirror();
    applyGate();
}

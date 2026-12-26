// ITavern-authored explicit UI-only adapter for Lodactio/Extension-Summaryception at the audited 6.7.0 commit.
// This is NOT SillyTavern and NOT a general jQuery/ST emulation layer. It installs only the narrow browser APIs
// that the official settings panel needs, disables functional controls, and never proxies model requests or keys.

const PROFILE = 'summaryception-ui-only';
const TEMPLATE_EXTENSION = 'third-party/Extension-Summaryception';
const TEMPLATE_NAME = 'settings';
const SETTINGS_ROOT = '#extensions_settings2 .sc-settings';
const CONTROL_SELECTOR = 'button, input, select, textarea';
const UNSUPPORTED = 'Summaryception UI-only adapter: summary generation, prompt injection, model connections, regex rewriting and memory persistence are not supported.';

function isElement(value) {
    return value instanceof Element;
}

function isDocument(value) {
    return typeof Document !== 'undefined' && value instanceof Document;
}

function isWindow(value) {
    return typeof Window !== 'undefined' && value instanceof Window;
}

// Minimal jQuery-shaped subset over native DOM. Only the methods listed here exist; this is deliberately not jQuery.
function createScopedDomQuery(queueGate) {
    const eventRegistry = new WeakMap();

    function parseEvents(spec) {
        return String(spec || '').split(/\s+/).filter(Boolean).map((part) => {
            const [type, ...namespaces] = part.split('.');
            return { type, namespace: namespaces.join('.') };
        }).filter((entry) => entry.type);
    }

    function registryFor(node) {
        let entries = eventRegistry.get(node);
        if (!entries) {
            entries = [];
            eventRegistry.set(node, entries);
        }
        return entries;
    }

    function addEvent(node, spec, selector, handler) {
        if (!node || typeof node.addEventListener !== 'function') return;
        const delegate = typeof selector === 'string';
        const callback = delegate ? handler : selector;
        if (typeof callback !== 'function') return;
        for (const { type, namespace } of parseEvents(spec)) {
            let listener;
            if (delegate) {
                listener = (event) => {
                    const rawTarget = event.target;
                    const matched = isElement(rawTarget) ? rawTarget.closest(selector) : null;
                    if (!matched || (isElement(node) && !node.contains(matched)) || (isDocument(node) && !node.documentElement.contains(matched))) return;
                    const result = callback.call(matched, event);
                    if (result === false) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                };
            } else {
                listener = (event) => {
                    const result = callback.call(node, event);
                    if (result === false) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                };
            }
            node.addEventListener(type, listener);
            registryFor(node).push({ type, namespace, selector: delegate ? selector : null, handler: callback, listener });
        }
    }

    function removeEvent(node, spec, selector, handler) {
        if (!node) return;
        const entries = eventRegistry.get(node);
        if (!entries) return;
        const specs = spec ? parseEvents(spec) : [{ type: null, namespace: '' }];
        for (let index = entries.length - 1; index >= 0; index -= 1) {
            const entry = entries[index];
            const matchesSpec = specs.some((specEntry) => (!specEntry.type || specEntry.type === entry.type)
                && (!specEntry.namespace || specEntry.namespace === entry.namespace));
            const matchesSelector = selector === undefined || selector === null || (typeof selector === 'string' && selector === entry.selector);
            const matchesHandler = handler === undefined || handler === null || handler === entry.handler;
            if (matchesSpec && matchesSelector && matchesHandler) {
                node.removeEventListener(entry.type, entry.listener);
                entries.splice(index, 1);
            }
        }
    }

    function parseHtml(html) {
        const template = document.createElement('template');
        template.innerHTML = String(html).trim();
        return Array.from(template.content.childNodes);
    }

    function toNodes(content) {
        if (content && content.__stCompatQuery === true) return Array.from(content);
        if (content instanceof Node) return [content];
        if (Array.isArray(content)) return content.filter((item) => item instanceof Node);
        return parseHtml(content == null ? '' : String(content));
    }

    function query(selector) {
        if (selector == null || selector === false) return collection([]);
        if (selector.__stCompatQuery === true) return selector;
        if (isElement(selector) || isDocument(selector) || isWindow(selector) || selector instanceof Node) return collection([selector]);
        if (Array.isArray(selector) || selector instanceof NodeList || selector instanceof HTMLCollection) return collection(Array.from(selector).filter((item) => item instanceof Node));
        if (typeof selector === 'string') {
            const text = selector.trim();
            if (text.startsWith('<')) return collection(parseHtml(text));
            return collection(Array.from(document.querySelectorAll(text)));
        }
        return collection([]);
    }

    function setVisibility(nodes, visible) {
        for (const node of nodes) {
            if (node instanceof HTMLElement || node instanceof SVGElement) node.style.display = visible ? '' : 'none';
        }
    }

    function collection(nodes) {
        const api = {
            __stCompatQuery: true,
            length: nodes.length,
            each(callback) {
                if (typeof callback === 'function') nodes.forEach((node, index) => callback.call(node, index, node));
                return api;
            },
            get(index) {
                if (index === undefined) return nodes.slice();
                return index < 0 ? nodes[nodes.length + index] : nodes[index];
            },
            find(selector) {
                const found = [];
                for (const node of nodes) {
                    if (isElement(node) || isDocument(node)) found.push(...node.querySelectorAll(selector));
                }
                return collection(Array.from(new Set(found)));
            },
            closest(selector) {
                const found = [];
                for (const node of nodes) {
                    const match = isElement(node) ? node.closest(selector) : null;
                    if (match) found.push(match);
                }
                return collection(found);
            },
            append(content) {
                const incoming = typeof content === 'string' ? null : toNodes(content);
                for (const target of nodes) {
                    if (typeof content === 'string') target.insertAdjacentHTML('beforeend', content);
                    else if ('append' in target) target.append(...incoming.map((node) => node.cloneNode(true)));
                }
                queueGate();
                return api;
            },
            prepend(content) {
                const incoming = typeof content === 'string' ? null : toNodes(content);
                for (const target of nodes) {
                    if (typeof content === 'string') target.insertAdjacentHTML('afterbegin', content);
                    else if ('prepend' in target) target.prepend(...incoming.map((node) => node.cloneNode(true)));
                }
                queueGate();
                return api;
            },
            empty() {
                for (const target of nodes) if ('replaceChildren' in target) target.replaceChildren();
                return api;
            },
            remove() {
                for (const node of nodes) if (isElement(node)) node.remove();
                return api;
            },
            replaceWith(content) {
                const incoming = toNodes(content);
                for (const node of nodes) {
                    if (isElement(node)) node.replaceWith(...incoming.map((item) => item.cloneNode(true)));
                }
                queueGate();
                return api;
            },
            attr(name, value) {
                if (value === undefined) return nodes.length && isElement(nodes[0]) ? nodes[0].getAttribute(name) : undefined;
                for (const node of nodes) if (isElement(node)) node.setAttribute(name, String(value));
                return api;
            },
            prop(name, value) {
                if (value === undefined) return nodes.length ? nodes[0][name] : undefined;
                for (const node of nodes) { try { node[name] = value; } catch { /* read-only property */ } }
                return api;
            },
            val(value) {
                if (value === undefined) return nodes.length && 'value' in nodes[0] ? nodes[0].value : undefined;
                for (const node of nodes) if ('value' in node) node.value = value == null ? '' : String(value);
                return api;
            },
            text(value) {
                if (value === undefined) return nodes.length ? nodes[0].textContent : undefined;
                for (const node of nodes) node.textContent = value == null ? '' : String(value);
                return api;
            },
            html(value) {
                if (value === undefined) return nodes.length && 'innerHTML' in nodes[0] ? nodes[0].innerHTML : undefined;
                for (const node of nodes) if ('innerHTML' in node) node.innerHTML = value == null ? '' : String(value);
                queueGate();
                return api;
            },
            data(key) {
                if (!nodes.length || !isElement(nodes[0])) return undefined;
                return nodes[0].getAttribute('data-' + String(key).replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase()));
            },
            addClass(names) {
                for (const node of nodes) if (isElement(node)) for (const name of String(names || '').split(/\s+/).filter(Boolean)) node.classList.add(name);
                return api;
            },
            removeClass(names) {
                for (const node of nodes) if (isElement(node)) for (const name of String(names || '').split(/\s+/).filter(Boolean)) node.classList.remove(name);
                return api;
            },
            toggleClass(names, state) {
                for (const node of nodes) {
                    if (!isElement(node)) continue;
                    for (const name of String(names || '').split(/\s+/).filter(Boolean)) {
                        if (state === undefined) node.classList.toggle(name);
                        else if (state) node.classList.add(name);
                        else node.classList.remove(name);
                    }
                }
                return api;
            },
            show(callback) {
                setVisibility(nodes, true);
                if (typeof callback === 'function') setTimeout(() => { if (nodes[0]) callback.call(nodes[0]); }, 0);
                return api;
            },
            hide(callback) {
                setVisibility(nodes, false);
                if (typeof callback === 'function') setTimeout(() => { if (nodes[0]) callback.call(nodes[0]); }, 0);
                return api;
            },
            toggle(state) {
                if (typeof state === 'boolean') setVisibility(nodes, state);
                else {
                    const hidden = nodes.every((node) => node instanceof HTMLElement && node.style.display === 'none');
                    setVisibility(nodes, hidden);
                }
                return api;
            },
            focus() {
                for (const node of nodes) if (typeof node.focus === 'function') { try { node.focus(); } catch { /* ignore */ } }
                return api;
            },
            select() {
                for (const node of nodes) if (typeof node.select === 'function') { try { node.select(); } catch { /* ignore */ } }
                return api;
            },
            on(events, selector, handler) {
                for (const node of nodes) addEvent(node, events, selector, handler);
                return api;
            },
            off(events, selector, handler) {
                for (const node of nodes) removeEvent(node, events, selector, handler);
                return api;
            },
        };
        nodes.forEach((node, index) => { api[index] = node; });
        return api;
    }

    return query;
}

export async function install({ extensionId, profile } = {}) {
    if (profile !== PROFILE) throw new Error('summaryception adapter refuses unsupported profile: ' + String(profile));
    if (typeof extensionId !== 'string' || !/^st-[a-z0-9-]+$/.test(extensionId)) throw new Error('invalid extension id for Summaryception adapter');
    const api = globalThis.SillyTavern;
    const ctx = api && typeof api.getContext === 'function' ? api.getContext() : null;
    const source = ctx && ctx.eventSource;
    if (!ctx || !source || typeof source.on !== 'function') throw new Error('Summaryception adapter requires the frame-local bridge context');

    const state = {
        profile: PROFILE,
        mode: 'experimental-ui-only',
        extensionId,
        templateFetched: false,
        templateFetches: 0,
        templateRenders: 0,
        bannerMounted: false,
        disabledControls: 0,
        suppressedEvents: [],
        unsupportedCalls: [],
        drawerToggles: 0,
    };
    Object.defineProperty(window, '__ITA_ST_COMPAT_ADAPTER__', { value: state, configurable: true, enumerable: true });

    // Fetch the official read-only template before the entry module runs so its async init can finish synchronously
    // with respect to bridge APP_READY delivery. Only this exact installed file is requested, with no credentials.
    const templateUrl = `/st-extensions/${encodeURIComponent(extensionId)}/settings.html`;
    const templateResponse = await fetch(templateUrl, { method: 'GET', credentials: 'omit', cache: 'no-store' });
    if (!templateResponse.ok || !/text\/html/i.test(templateResponse.headers.get('content-type') || '')) {
        throw new Error('Summaryception adapter could not load the verified settings template: HTTP ' + templateResponse.status);
    }
    const templateHtml = await templateResponse.text();
    state.templateFetched = true;
    state.templateFetches += 1;

    let gateTimer = null;
    function queueGate() {
        if (gateTimer !== null) return;
        gateTimer = setTimeout(() => { gateTimer = null; applyGate(); }, 0);
    }

    function applyGate() {
        const root = document.querySelector(SETTINGS_ROOT);
        if (!(root instanceof HTMLElement)) return;
        const settings = ctx.extensionSettings && ctx.extensionSettings.summaryception;
        if (settings) {
            // Master processing is forced off in memory, and unsupported connection credentials are never retained.
            settings.enabled = false;
            if (settings.openaiKey) settings.openaiKey = '';
        }
        if (!root.querySelector('[data-st-adapter-banner]')) {
            const banner = document.createElement('div');
            banner.dataset.stAdapterBanner = PROFILE;
            banner.setAttribute('role', 'status');
            banner.style.cssText = 'margin:8px 0 10px;padding:10px 12px;border:1px solid #a56b2a;border-radius:8px;background:#2d2114;color:#ffe0b3;font-size:12px;line-height:1.65;';
            banner.textContent = '实验性 UI 适配（experimental-ui-only）· Summaryception 6.7.0：仅加载官方设置面板。摘要生成、提示词注入、模型连接、正则改写与记忆持久化均未启用；下方功能控件已禁用，请勿输入 API 密钥或凭据。';
            root.prepend(banner);
        }
        const keyInput = document.getElementById('summaryception_openai_key');
        if (keyInput instanceof HTMLInputElement) {
            keyInput.value = '';
            keyInput.disabled = true;
            keyInput.setAttribute('aria-disabled', 'true');
            keyInput.title = 'Model connections are disabled in the UI-only adapter.';
        }
        let disabled = 0;
        for (const control of root.querySelectorAll(CONTROL_SELECTOR)) {
            if (control instanceof HTMLButtonElement || control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement) {
                control.disabled = true;
                control.setAttribute('aria-disabled', 'true');
                if (!control.title) control.title = 'Disabled in the experimental UI-only adapter.';
                disabled += 1;
            }
        }
        const enabled = document.getElementById('sc_enabled');
        if (enabled instanceof HTMLInputElement) enabled.checked = false;
        state.bannerMounted = true;
        state.disabledControls = disabled;
    }

    const query = createScopedDomQuery(queueGate);
    window.$ = query;
    window.jQuery = query;

    // Frame-local drawer toggle (SillyTavern's own UI script is not present here). Headers are not form controls.
    document.addEventListener('click', (event) => {
        const target = event.target;
        const header = isElement(target) ? target.closest('#extensions_settings2 .sc-settings .inline-drawer-header') : null;
        if (!header) return;
        const drawer = header.closest('.inline-drawer');
        const content = drawer ? Array.from(drawer.children).find((child) => child.classList && child.classList.contains('inline-drawer-content')) : null;
        if (!(content instanceof HTMLElement)) return;
        const closing = content.style.display !== 'none';
        content.style.display = closing ? 'none' : '';
        header.classList.toggle('closed', closing);
        state.drawerToggles += 1;
    });

    // The only template this adapter renders is the official root-level settings template, raw and read-only.
    ctx.renderExtensionTemplateAsync = async function renderExtensionTemplateAsync(extensionName, templateName, data) {
        if (extensionName !== TEMPLATE_EXTENSION || templateName !== TEMPLATE_NAME || (data && typeof data === 'object' && Object.keys(data).length > 0)) {
            const message = 'Summaryception UI-only adapter only renders third-party/Extension-Summaryception settings without template data';
            state.unsupportedCalls.push('renderExtensionTemplateAsync:' + String(extensionName) + '/' + String(templateName));
            throw new Error(message);
        }
        state.templateRenders += 1;
        const settings = ctx.extensionSettings && ctx.extensionSettings.summaryception;
        if (settings) {
            // Force processing off before official APP_READY handlers run; no prompt injection is attempted.
            settings.enabled = false;
            if (settings.openaiKey) settings.openaiKey = '';
        }
        return templateHtml;
    };

    // Profile/connection management is disabled. This tiny handleDropdown shape prevents the official fallback from
    // issuing host profile API requests; no sendRequest or request-proxy capability is provided.
    ctx.ConnectionManagerRequestService = Object.freeze({
        handleDropdown(selectElement) {
            if (!(selectElement instanceof HTMLSelectElement)) return;
            selectElement.innerHTML = '<option value="">-- Unavailable in UI-only adapter --</option>';
            selectElement.disabled = true;
            selectElement.setAttribute('aria-disabled', 'true');
        },
    });

    ctx.setExtensionPrompt = function setExtensionPrompt() {
        state.unsupportedCalls.push('setExtensionPrompt');
        throw new Error(UNSUPPORTED);
    };

    // UI-only means no automatic side effects. Keep only APP_READY so the official render/update callback runs;
    // message, chat, generation and prompt events must never schedule summary work or injection in this profile.
    const originalOn = source.on.bind(source);
    const allowedEvent = ctx.event_types && ctx.event_types.APP_READY;
    source.on = function guardedOn(event, listener, once) {
        if (event !== allowedEvent) {
            state.suppressedEvents.push(String(event));
            return;
        }
        return originalOn(event, listener, once);
    };

    // Tiny scoped notification sink for any official UI code path that reaches toastr; not a general toast library.
    function notify(kind, message, title) {
        const container = document.querySelector(SETTINGS_ROOT);
        if (!(container instanceof HTMLElement)) return;
        const line = document.createElement('div');
        line.dataset.stAdapterNotice = kind;
        line.style.cssText = 'margin:6px 0;padding:6px 8px;border:1px solid #3e4655;border-radius:6px;background:#1b2029;color:#d9dee8;font-size:11px;';
        line.textContent = (title ? title + ': ' : '') + String(message);
        container.prepend(line);
        setTimeout(() => line.remove(), 4000);
    }
    const toastr = {
        info(message, title) { notify('info', message, title); },
        success(message, title) { notify('success', message, title); },
        warning(message, title) { notify('warning', message, title); },
        error(message, title) { notify('error', message, title); },
        clear() { /* no persistent queue */ },
    };
    window.toastr = toastr;

    // Keep the adapter observable for the pinned E2E without exposing host capabilities.
    state.supportedEvents = [allowedEvent];
    state.controlsLocked = true;
}

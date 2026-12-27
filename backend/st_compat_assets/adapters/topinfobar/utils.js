// Profile-scoped pure helper exports for the audited TopInfoBar adapter only. No host/state/network access.
export function debounce(fn, delay) {
    let timer = null;
    function wrapped(...args) {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => { timer = null; fn.apply(this, args); }, Number(delay) || 0);
    }
    wrapped.cancel = () => { if (timer !== null) clearTimeout(timer); timer = null; };
    return wrapped;
}

export function timestampToMoment(value) {
    const date = value instanceof Date ? value : new Date(value);
    const valid = !Number.isNaN(date.getTime());
    return {
        _date: date,
        valueOf() { return valid ? date.getTime() : 0; },
        format(pattern) {
            if (!valid) return '';
            const text = String(pattern || '');
            if (text === 'l') return date.toLocaleDateString();
            if (text === 'LL LT' || text === 'LLL') return date.toLocaleString();
            if (text === 'LT') return date.toLocaleTimeString();
            return date.toLocaleString();
        },
    };
}

export function sortMoments(a, b) {
    const left = typeof a?.valueOf === 'function' ? Number(a.valueOf()) : Number(a) || 0;
    const right = typeof b?.valueOf === 'function' ? Number(b.valueOf()) : Number(b) || 0;
    return left - right;
}

export function uuidv4() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
        const r = Math.floor(Math.random() * 16);
        return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
}

export async function waitUntilCondition(predicate, interval = 100) {
    while (typeof predicate === 'function' && !predicate()) await new Promise((resolve) => setTimeout(resolve, Math.max(20, Number(interval) || 100)));
    return true;
}

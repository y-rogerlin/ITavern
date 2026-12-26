/** IndexedDB local cache: server SQLite remains source of truth; cache only avoids blank / offline views. */
import { openDB } from 'idb';
import type { Message, Session } from '../types';

const dbPromise = openDB('itavern-cache', 1, {
  upgrade(db) {
    if (!db.objectStoreNames.contains('messages')) db.createObjectStore('messages');
    if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions');
  },
});

export interface MessageSnapshot { messages: Message[]; hasMore: boolean; total: number; ts: number; }
export interface SessionSnapshot { sessions: Session[]; ts: number; }

function plain<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }

export async function cacheMessages(sessionId: string, messages: Message[], hasMore: boolean, total: number): Promise<void> {
  try {
    const db = await dbPromise;
    // keep the cache bounded: the last 600 loaded messages per session
    const snapshot: MessageSnapshot = { messages: plain(messages.slice(-600)), hasMore, total, ts: Date.now() };
    await db.put('messages', snapshot, sessionId);
  } catch { /* cache is best effort */ }
}

export async function readCachedMessages(sessionId: string): Promise<MessageSnapshot | undefined> {
  try { const db = await dbPromise; return await db.get('messages', sessionId) as MessageSnapshot | undefined; } catch { return undefined; }
}

export async function cacheSessionList(sessions: Session[]): Promise<void> {
  try { const db = await dbPromise; await db.put('sessions', { sessions: plain(sessions), ts: Date.now() } as SessionSnapshot, 'list'); } catch { /* ignore */ }
}

export async function readCachedSessionList(): Promise<SessionSnapshot | undefined> {
  try { const db = await dbPromise; return await db.get('sessions', 'list') as SessionSnapshot | undefined; } catch { return undefined; }
}

export async function clearChatCache(): Promise<void> {
  try { const db = await dbPromise; await db.clear('messages'); await db.clear('sessions'); } catch { /* ignore */ }
}

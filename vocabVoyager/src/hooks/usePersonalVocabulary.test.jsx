import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import usePersonalVocabulary from './usePersonalVocabulary';
import { supabase } from '../lib/supabase';
import { createEntry, deckKey, emptyDeck, gradeEntry, recoveryKey } from '../lib/personalVocabulary';

jest.mock('../lib/supabase', () => ({ isSupabaseConfigured: true, supabase: { from: jest.fn() } }));
const { randomFillSync } = require('crypto');
if (!window.crypto?.getRandomValues) {
  Object.defineProperty(window, 'crypto', { value: { getRandomValues: randomFillSync }, configurable: true });
}
let host, root, notebook;
function Harness({ owner }) { notebook = usePersonalVocabulary(owner); return <span>{notebook.status}</span>; }

function cloudWith(initial = []) {
  const rows = new Map(initial.map(entry => [entry.id, entry]));
  const cloud = { rows, beforeUpdate: null, writes: 0 };
  supabase.from.mockImplementation(() => ({
    select: () => readQuery(() => ({ data: [...rows.values()].map(payload => ({ entry_id: payload.id, payload })) })),
    upsert: (batch, options) => ({
      select: () => ({
        abortSignal: async () => {
          expect(options.ignoreDuplicates).toBe(true);
          const data = [];
          for (const { entry_id, payload } of batch) {
            if (rows.has(entry_id)) continue;
            rows.set(entry_id, payload);
            data.push({ entry_id });
            cloud.writes++;
          }
          return { data };
        }
      })
    }),
    update: ({ payload }) => {
      const conditions = {};
      const request = {
        eq: (key, value) => { conditions[key] = value; return request; },
        is: (key, value) => request.eq(key, value),
        select: () => request,
        abortSignal: async () => {
          cloud.beforeUpdate?.(rows);
          const row = rows.get(payload.id);
          if (row.updatedAt !== conditions['payload->>updatedAt'] ||
              (row.syncRevision ?? null) !== conditions['payload->>syncRevision']) return { data: [] };
          rows.set(payload.id, payload);
          cloud.writes++;
          return { data: [{ entry_id: payload.id }] };
        }
      };
      return request;
    }
  }));
  return cloud;
}

function readQuery(result) {
  let cursor;
  const request = {
    eq: () => request, order: () => request, limit: () => request,
    gt: (_key, value) => { cursor = value; return request; },
    abortSignal: async () => {
      const response = result();
      if (cursor !== undefined && response.data) response.data = response.data.filter(row => row.entry_id > cursor);
      response.data?.sort((a, b) => a.entry_id.localeCompare(b.entry_id));
      return response;
    }
  };
  return request;
}

beforeEach(() => {
  jest.useFakeTimers(); localStorage.clear();
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  cloudWith();
});
afterEach(() => { act(() => root.unmount()); host.remove(); jest.useRealTimers(); jest.restoreAllMocks(); jest.clearAllMocks(); });

test('switching accounts does not copy another account or guest words', async () => {
  const entry = createEntry({ term: 'private phrase', definition: 'a private meaning' }, 1, 100);
  localStorage.setItem(deckKey('alice'), JSON.stringify({ ...emptyDeck(), entries: [entry] }));
  await act(async () => root.render(<Harness owner="alice"/>));
  expect(notebook.deck.entries[0].term).toBe('private phrase');
  await act(async () => root.render(<Harness owner="bob"/>));
  expect(notebook.deck.entries).toEqual([]);
  expect(JSON.parse(localStorage.getItem(deckKey('alice'))).entries).toHaveLength(1);
});

test('an unavailable cloud leaves a newly saved phrase in browser storage', async () => {
  supabase.from.mockImplementation(() => ({ select: () => readQuery(() => ({ error: new Error('paused') })) }));
  await act(async () => root.render(<Harness owner="alice"/>));
  act(() => notebook.update(d => ({ ...d, entries: [createEntry({ term: 'saved offline', definition: 'still here' }, d.visit)] })));
  await act(async () => { jest.advanceTimersByTime(1600); });
  expect(notebook.status).toContain('cloud unavailable');
  expect(JSON.parse(localStorage.getItem(deckKey('alice'))).entries[0].term).toBe('saved offline');
});

test('a successful cloud merge refreshes on focus and the regular interval', async () => {
  const cloud = cloudWith();
  await act(async () => root.render(<Harness owner="alice"/>));
  await act(async () => { jest.advanceTimersByTime(1600); });
  expect(notebook.status).toBe('Synced to your account');
  const calls = supabase.from.mock.calls.length;
  await act(async () => { jest.advanceTimersByTime(5000); });
  expect(supabase.from.mock.calls).toHaveLength(calls);
  cloud.rows.set('phone phrase', createEntry({ term: 'phone phrase', definition: 'From another device.' }, 1));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(notebook.deck.entries.map(e => e.id)).toEqual(['phone phrase']);
  await act(async () => { jest.advanceTimersByTime(45000); });
  expect(cloud.writes).toBe(0);
});

test('a corrupted notebook is not silently overwritten', async () => {
  localStorage.setItem(deckKey(), '{broken');
  await act(async () => root.render(<Harness/>));
  act(() => notebook.update(d => ({ ...d, entries: [createEntry({ term: 'new phrase', definition: 'new' }, 1)] })));
  expect(localStorage.getItem(deckKey())).toBe('{broken');
  expect(notebook.error).toContain('only in memory');
});

test('a failed durable save keeps the collection intact and can be retried', async () => {
  await act(async () => root.render(<Harness/>));
  const entry = createEntry({ term: 'forte', definition: 'A strength.' }, notebook.deck.visit);
  const storage = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError'); });
  let result;
  act(() => { result = notebook.update(d => ({ ...d, entries: [entry] }), { requirePersistence: true }); });
  expect(result.persisted).toBe(false);
  expect(notebook.deck.entries).toHaveLength(0);
  expect(JSON.parse(localStorage.getItem(deckKey())).entries).toHaveLength(0);
  storage.mockRestore();
  act(() => { result = notebook.update(d => ({ ...d, entries: [entry] }), { requirePersistence: true }); });
  expect(result.persisted).toBe(true);
  expect(JSON.parse(localStorage.getItem(deckKey())).entries[0].term).toBe('forte');
});

test('a failure to write the visit counter does not hide previously saved words', async () => {
  const entry = createEntry({ term: 'already saved', definition: 'Kept safe.' }, 1);
  localStorage.setItem(deckKey(), JSON.stringify({ ...emptyDeck(), entries: [entry] }));
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError'); });
  await act(async () => root.render(<Harness/>));
  expect(notebook.deck.entries[0].term).toBe('already saved');
  expect(notebook.error).toContain('saved words were opened');
});

test('a missing cloud table is reported as sync setup while browser words stay saved', async () => {
  supabase.from.mockImplementation(() => ({ select: () => readQuery(() => ({ error: { code: 'PGRST205' } })) }));
  await act(async () => root.render(<Harness owner="alice"/>));
  act(() => notebook.update(d => ({ ...d, entries: [createEntry({ term: 'local first', definition: 'Saved here.' }, d.visit)] })));
  await act(async () => { jest.advanceTimersByTime(1600); });
  expect(notebook.status).toContain('account sync needs setup');
  expect(JSON.parse(localStorage.getItem(deckKey('alice'))).entries[0].term).toBe('local first');
});

test('backs up the local deck and merges phone and PC words with recall progress', async () => {
  const base = createEntry({ term: 'common phrase', definition: 'Old definition' }, 3, 100);
  const reviewed = gradeEntry(base, 'easy', 3, 300);
  const phoneOnly = createEntry({ term: 'phone only', definition: 'Kept' }, 3, 150);
  const localOnly = createEntry({ term: 'PC only', definition: 'Kept' }, 10, 150);
  const edited = { ...base, definition: 'PC definition', updatedAt: 250 };
  const cloud = cloudWith([reviewed, phoneOnly]);
  const local = { ...emptyDeck(), visit: 10, lastOpenedAt: Date.now(), entries: [localOnly, edited] };
  localStorage.setItem(deckKey('alice'), JSON.stringify(local));
  await act(async () => root.render(<Harness owner="alice"/>));
  expect(JSON.parse(localStorage.getItem(recoveryKey('alice'))).entries.map(e => e.id))
    .toEqual(['pc only', 'common phrase']);
  await act(async () => { jest.advanceTimersByTime(1600); });
  expect(notebook.status).toBe('Synced to your account');
  expect(notebook.deck.entries.map(e => e.id).sort()).toEqual(['common phrase', 'pc only', 'phone only']);
  expect(cloud.rows.get('common phrase')).toMatchObject({
    definition: 'PC definition', stage: 2, reviews: 1, lastReviewedAt: 300, nextVisit: 12
  });
  await act(async () => { await notebook.sync(); });
  expect(cloud.writes).toBe(2);
  expect(notebook.deck.entries.find(e => e.id === 'common phrase').nextVisit).toBe(12);
});

test('refetches after a concurrent write instead of overwriting a newer removal', async () => {
  const entry = createEntry({ term: 'shared', definition: 'Original' }, 2, 100);
  const cloud = cloudWith([entry]);
  const local = { ...emptyDeck(), entries: [{ ...entry, definition: 'PC edit', updatedAt: 200 }] };
  localStorage.setItem(deckKey('alice'), JSON.stringify(local));
  cloud.beforeUpdate = rows => {
    rows.set(entry.id, { ...entry, deleted: true, updatedAt: 300, syncRevision: 'phone-revision' });
    cloud.beforeUpdate = null;
  };
  await act(async () => root.render(<Harness owner="alice"/>));
  await act(async () => { jest.advanceTimersByTime(1600); });
  expect(cloud.rows.get(entry.id)).toMatchObject({ deleted: true, updatedAt: 300 });
  expect(notebook.deck.entries[0].deleted).toBe(true);
  expect(JSON.parse(notebook.recovery).entries[0].definition).toBe('PC edit');
});

import { mergeEntries, rebaseEntries, validateBackup } from './personalVocabulary';

const table = 'personal_vocabulary';
const columns = 'entry_id,payload';
const pageSize = 250;

const dataFrom = async request => {
  const { data, error, status } = await request;
  if (error) throw Object.assign(new Error(error.message), { code: error.code, status });
  return data;
};

function comparable({ nextVisit, syncRevision, ...entry }) {
  const shared = {
    ...entry,
    contentUpdatedAt: entry.contentUpdatedAt ?? entry.updatedAt,
    lastReviewedAt: entry.lastReviewedAt || 0,
    reviews: entry.reviews || 0,
    lapses: entry.lapses || 0,
  };
  return JSON.stringify(shared, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
}

const newRevision = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, '0')).join('');

export async function fetchNotebook(client, owner, signal) {
  const rows = [];
  let cursor;
  for (;;) {
    let request = client.from(table).select(columns).eq('user_id', owner)
      .order('entry_id').limit(pageSize);
    if (cursor !== undefined) request = request.gt('entry_id', cursor);
    const page = await dataFrom(request.abortSignal(signal));
    if (!page.length) break;
    rows.push(...page);
    cursor = page[page.length - 1].entry_id;
  }
  const entries = validateBackup({ version: 1, entries: rows.map(row => row.payload) });
  return new Map(rows.map((row, index) => [row.entry_id, { raw: row.payload, entry: entries[index] }]));
}

export function mergeNotebook(deck, cloud) {
  const incoming = rebaseEntries(Array.from(cloud.values(), row => row.entry), deck.visit);
  return { ...deck, entries: mergeEntries(deck.entries, incoming) };
}

export async function pushNotebook(client, owner, deck, cloud, signal) {
  const inserts = [];
  const updates = [];
  for (const entry of deck.entries) {
    const previous = cloud.get(entry.id);
    if (previous && comparable(previous.entry) === comparable(entry)) continue;
    const payload = { ...entry, syncRevision: newRevision() };
    if (previous) updates.push({ payload, previous: previous.raw });
    else inserts.push({ user_id: owner, entry_id: entry.id, payload });
  }

  // New rows never replace another device's insert. A skipped row is pulled again.
  let conflicted = false;
  for (let i = 0; i < inserts.length; i += 50) {
    const batch = inserts.slice(i, i + 50);
    const written = await dataFrom(client.from(table)
      .upsert(batch, { onConflict: 'user_id,entry_id', ignoreDuplicates: true })
      .select('entry_id').abortSignal(signal));
    if (written.length !== batch.length) conflicted = true;
  }

  // Update each changed row only if the exact revision we pulled is still current.
  // Older rows have timestamps but no revision. The first new write adds a revision.
  for (let i = 0; i < updates.length; i += 8) {
    const written = await Promise.all(updates.slice(i, i + 8).map(({ payload, previous }) => {
      const row = client.from(table).update({ payload }).eq('user_id', owner)
        .eq('entry_id', payload.id).eq('payload->>updatedAt', previous.updatedAt);
      const guarded = previous.syncRevision
        ? row.eq('payload->>syncRevision', previous.syncRevision)
        : row.is('payload->>syncRevision', null);
      return dataFrom(guarded.select('entry_id').abortSignal(signal));
    }));
    if (written.some(rows => !rows.length)) conflicted = true;
  }
  return !conflicted;
}

export function syncFailure(error) {
  if (['42P01', 'PGRST205', '42501'].includes(error.code)) return 'account sync needs setup';
  if (error.status === 401 || error.code === 'PGRST301') return 'account session needs attention';
  return 'cloud unavailable';
}

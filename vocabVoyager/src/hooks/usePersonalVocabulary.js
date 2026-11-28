import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { deckKey, emptyDeck, mergeEntries, openVisit, readDeck, recoveryKey } from '../lib/personalVocabulary';
import { fetchNotebook, mergeNotebook, pushNotebook, syncFailure } from '../lib/personalVocabularySync';

export default function usePersonalVocabulary(owner) {
  const [deck, setDeck] = useState(emptyDeck);
  const [status, setStatus] = useState('Saved on this browser');
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [recovery, setRecovery] = useState(null);
  const [revision, setRevision] = useState(0);
  const ref = useRef(deck);
  const scope = useRef(null);
  const locked = useRef(false);

  const backUp = useCallback(deckToKeep => {
    const key = recoveryKey(owner);
    const original = localStorage.getItem(key);
    if (original) { setRecovery(original); return; }
    if (!deckToKeep.entries.length) return;
    const snapshot = JSON.stringify(deckToKeep);
    localStorage.setItem(key, snapshot);
    setRecovery(snapshot);
  }, [owner]);

  useEffect(() => {
    const current = { owner, flight: null };
    scope.current = current;
    setReady(false); locked.current = false;
    setRecovery(null);
    try {
      const previous = readDeck(localStorage, owner);
      const loaded = openVisit(previous);
      ref.current = loaded; setDeck(loaded); setError('');
      try {
        backUp(previous);
        localStorage.setItem(deckKey(owner), JSON.stringify(loaded));
      }
      catch { setError('Your saved words were opened, but browser storage is full or unavailable. Export a backup before leaving.'); }
    } catch {
      locked.current = true; ref.current = emptyDeck(); setDeck(ref.current);
      setError('Browser storage could not be opened. Existing data has not been overwritten. Export any unsaved work before leaving.');
    }
    setStatus('Saved on this browser'); setReady(true);
    return () => {
      scope.current = null;
      current.flight?.controller.abort();
    };
  }, [owner, backUp]);

  const update = useCallback((change, { requirePersistence = false, preserveBackup = false } = {}) => {
    if (!scope.current || scope.current.owner !== owner) return { persisted: false, changed: false };
    const next = change(ref.current);
    if (next === ref.current) return { persisted: !locked.current, changed: false };
    let failure = null;
    try {
      if (locked.current) throw new Error('Storage unavailable');
      if (preserveBackup) backUp(ref.current);
      localStorage.setItem(deckKey(owner), JSON.stringify(next));
      setError(''); setStatus(owner ? 'Saved here · sync pending' : 'Saved on this browser');
    } catch {
      const message = 'Changes are only in memory: browser storage is unavailable or full. Export a backup before leaving.';
      setError(message); setStatus('Not saved to this browser');
      failure = message;
    }
    if (failure && requirePersistence) return { persisted: false, changed: false, error: failure };
    ref.current = next; setDeck(next); setRevision(v => v + 1);
    return { persisted: !failure, changed: true, error: failure };
  }, [owner, backUp]);

  const sync = useCallback(async function synchronize() {
    const current = scope.current;
    if (!owner || !current || current.owner !== owner || locked.current) return;
    if (!isSupabaseConfigured) { setStatus('Saved here · account sync needs setup'); return; }
    if (current.flight) { current.flight.pending = true; return; }
    const controller = new AbortController();
    const flight = { pending: false, controller };
    current.flight = flight;
    setStatus('Syncing…');
    const timeout = setTimeout(() => controller.abort(), 25000);
    const stillCurrent = () => scope.current === current && !controller.signal.aborted;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const cloud = await fetchNotebook(supabase, owner, controller.signal);
        if (!stillCurrent()) return;
        const next = mergeNotebook(ref.current, cloud);
        try {
          backUp(ref.current);
          localStorage.setItem(deckKey(owner), JSON.stringify(next));
        } catch {
          setStatus('Sync paused · backup could not be saved');
          setError('Browser storage could not save the notebook and its recovery copy. Download a backup before leaving.');
          return;
        }
        ref.current = next; setDeck(next); setError('');
        const saved = await pushNotebook(supabase, owner, next, cloud, controller.signal);
        if (!stillCurrent()) return;
        if (saved) {
          const hasNewChanges = ref.current !== next;
          setStatus(hasNewChanges ? 'Saved here · sync pending' : 'Synced to your account');
          return;
        }
      }
      setStatus('Saved here · sync pending');
    } catch (error) {
      if (scope.current === current) setStatus(`Saved here · ${syncFailure(error)}`);
    }
    finally {
      clearTimeout(timeout);
      current.flight = null;
      if (flight.pending && scope.current === current) void synchronize();
    }
  }, [owner, backUp]);

  useEffect(() => {
    if (!ready || !owner) return;
    const timer = setTimeout(sync, 1500);
    return () => clearTimeout(timer);
    // Only local edits trigger syncing; the merge itself must not start a sync loop.
  }, [ready, owner, revision, sync]);

  useEffect(() => {
    if (!ready) return;
    const refresh = () => { if (document.visibilityState === 'visible' && navigator.onLine) void sync(); };
    const resume = () => {
      if (document.visibilityState !== 'visible') return;
      update(d => openVisit(d));
      refresh();
    };
    const changed = event => {
      if (event.key !== deckKey(owner) || !event.newValue || locked.current) return;
      try {
        const other = JSON.parse(event.newValue);
        if (other.version !== 1 || !Array.isArray(other.entries)) return;
        // A storage event already represents a persisted edit; do not echo it back.
        const next = { ...ref.current, visit: Math.max(ref.current.visit, other.visit), lastOpenedAt: Math.max(ref.current.lastOpenedAt, other.lastOpenedAt), entries: mergeEntries(ref.current.entries, other.entries) };
        ref.current = next; setDeck(next);
        setRevision(v => v + 1);
      } catch { /* Leave the current notebook intact. */ }
    };
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', refresh);
    window.addEventListener('storage', changed);
    const poll = owner ? setInterval(refresh, 45000) : null;
    return () => {
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', refresh);
      window.removeEventListener('storage', changed);
      clearInterval(poll);
    };
  }, [ready, owner, sync, update]);

  return { deck, update, status, error, ready, sync, recovery };
}

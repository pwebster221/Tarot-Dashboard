// Shared localStorage-backed list of selected interpretive framework skill IDs.
import { useState, useCallback } from 'react';

const KEY = 'arcanum:frameworks';

function readInitial(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function useFrameworks(): [string[], (id: string) => void, () => void] {
  const [selected, setSelected] = useState<string[]>(readInitial);

  const toggle = useCallback((id: string) => {
    setSelected((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const clear = useCallback(() => {
    setSelected([]);
    try { localStorage.setItem(KEY, JSON.stringify([])); } catch { /* ignore */ }
  }, []);

  return [selected, toggle, clear];
}

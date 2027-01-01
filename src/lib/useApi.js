import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

// Stale-while-revalidate: a page shows the last data it had for a path at once, then refreshes it.
// The same GET in flight twice (two panels on one page) is sent once. The cache is per tab and
// is emptied on sign-out (api.js clears it with the session).
const cache = new Map(); // path -> data
const inflight = new Map(); // path -> Promise
export function clearApiCache() {
  cache.clear();
  inflight.clear();
}
if (typeof window !== "undefined") {
  window.addEventListener("stabyl:signed-out", clearApiCache);
  window.addEventListener("stabyl:changed", () => inflight.clear());
}

function fetchShared(path) {
  if (inflight.has(path)) return inflight.get(path);
  const p = api(path)
    .then((data) => {
      cache.set(path, data);
      return data;
    })
    .finally(() => inflight.delete(path));
  inflight.set(path, p);
  return p;
}

export function useApi(path) {
  const [state, setState] = useState(() => ({ data: path && cache.has(path) ? cache.get(path) : null, loading: true, error: null }));
  const current = useRef(path);
  current.current = path;

  const reload = useCallback(async () => {
    if (!path) return;
    setState((s) => ({ data: s.data ?? cache.get(path) ?? null, loading: true, error: null }));
    try {
      const data = await fetchShared(path);
      if (current.current === path) setState({ data, loading: false, error: null });
    } catch (error) {
      cache.delete(path);
      if (current.current === path) setState({ data: null, loading: false, error });
    }
  }, [path]);

  useEffect(() => {
    // A new path starts from what the cache has for it, not the previous path's data
    setState({ data: path && cache.has(path) ? cache.get(path) : null, loading: true, error: null });
    reload();
  }, [path, reload]);

  return { ...state, reload };
}

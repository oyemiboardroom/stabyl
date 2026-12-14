import { useEffect, useState } from "react";
import { api } from "@/lib/api";

let cache = null;
let inflight = null;

export function loadMeta() {
  if (cache) return Promise.resolve(cache);
  inflight ||= api("/meta").then((m) => (cache = m));
  return inflight;
}

export function useMeta() {
  const [meta, setMeta] = useState(cache);
  useEffect(() => {
    if (!cache) loadMeta().then(setMeta).catch(() => {});
  }, []);
  return meta;
}

export function invalidateMeta() {
  cache = null;
  inflight = null;
}

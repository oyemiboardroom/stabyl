import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

export function useApi(path) {
  const [state, setState] = useState({ data: null, loading: true, error: null });
  const current = useRef(path);
  current.current = path;

  const reload = useCallback(async () => {
    if (!path) return;
    setState((s) => ({ ...s, loading: true }));
    try {
      const data = await api(path);
      if (current.current === path) setState({ data, loading: false, error: null });
    } catch (error) {
      if (current.current === path) setState({ data: null, loading: false, error });
    }
  }, [path]);

  useEffect(() => {
    reload();
  }, [reload]);

  return { ...state, reload };
}

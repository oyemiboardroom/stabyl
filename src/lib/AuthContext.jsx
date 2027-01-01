import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { api, getToken, setToken } from "@/lib/api";
import { clearApiCache } from "@/lib/useApi";

// The signed-in user (GET /auth/me), and sign-in / sign-out. user is undefined while loading and
// null when signed out.
const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(getToken() ? undefined : null);

  const refresh = useCallback(async () => {
    if (!getToken()) return setUser(null);
    try {
      setUser(await api("/auth/me"));
    } catch {
      setUser(null);
    }
  }, []);

  useEffect(() => {
    refresh();
    const out = () => setUser(null);
    const change = () => setUser((u) => (u ? { ...u, must_change_password: true } : u));
    window.addEventListener("stabyl:signed-out", out);
    window.addEventListener("stabyl:password-change", change);
    return () => {
      window.removeEventListener("stabyl:signed-out", out);
      window.removeEventListener("stabyl:password-change", change);
    };
  }, [refresh]);

  async function login(username, password) {
    const res = await api("/auth/login", { method: "POST", body: { username, password } });
    setToken(res.token);
    clearApiCache();
    setUser(res.user);
    return res.user;
  }
  async function changePassword(current_password, new_password) {
    const res = await api("/auth/password", { method: "POST", body: { current_password, new_password } });
    setToken(res.token);
    setUser(res.user);
  }
  function logout() {
    setToken(null);
    clearApiCache(); // the next person to sign in here doesn't see this one's pages
    setUser(null);
  }
  const can = (perm) => !!user?.perms?.includes(perm);

  return <AuthContext.Provider value={{ user, login, logout, changePassword, can, refresh }}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);

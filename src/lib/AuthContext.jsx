import { createContext, useContext, useState } from "react";

// Demo users to show maker-checker. The API receives the actor in X-Actor.
export const USERS = [
  { id: "tunde.bakare", full_name: "Tunde Bakare", email: "Finance · checker", role: "checker" },
  { id: "ada.okonkwo", full_name: "Ada Okonkwo", email: "Finance · maker", role: "maker" },
];

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [userId, setUserId] = useState(() => localStorage.getItem("stabyl.actor") || USERS[0].id);
  const user = USERS.find((u) => u.id === userId) || USERS[0];

  function switchUser() {
    const next = USERS[(USERS.findIndex((u) => u.id === user.id) + 1) % USERS.length];
    localStorage.setItem("stabyl.actor", next.id);
    setUserId(next.id);
  }

  return <AuthContext.Provider value={{ user, switchUser, logout: switchUser }}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);

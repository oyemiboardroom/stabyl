import React from "react";
import ReactDOM from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { AuthProvider, useAuth } from "@/lib/AuthContext";
import { SignIn, ChangePassword } from "@/pages/SignIn";
import { router } from "@/router";
import "./index.css";

// The console once someone is signed in; until then, sign-in (or a temporary password to change)
function Gate() {
  const { user } = useAuth();
  if (user === undefined) return null; // checking the saved session
  if (!user) return <SignIn />;
  if (user.must_change_password) return <ChangePassword />;
  return <RouterProvider router={router} />;
}

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <AuthProvider>
      <Gate />
    </AuthProvider>
  </React.StrictMode>,
);

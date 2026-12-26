import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { authService } from '../services/auth.service.js';

const AuthContext = createContext(null);
const SESSION_HINT_KEY = 'sillage.hasSession';

function readSessionHint() {
  try { return localStorage.getItem(SESSION_HINT_KEY) === '1'; } catch { return false; }
}

function writeSessionHint(on) {
  try {
    if (on) localStorage.setItem(SESSION_HINT_KEY, '1');
    else localStorage.removeItem(SESSION_HINT_KEY);
  } catch { /* storage unavailable: the server cookie still decides auth */ }
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  /* True until the first /me call resolves. Without this flag a protected
     route would bounce a signed-in user to /login on every page load,
     because `user` is null for the few hundred ms before /me returns. */
  const [initialising, setInitialising] = useState(readSessionHint);

  useEffect(() => {
    if (!initialising) return undefined;
    let cancelled = false;

    (async () => {
      try {
        const data = await authService.me();
        if (!cancelled) setUser(data.user);
      } catch {
        // Expired or cleared cookie: drop the hint and treat as signed out.
        writeSessionHint(false);
        if (!cancelled) setUser(null);
      } finally {
        if (!cancelled) setInitialising(false);
      }
    })();

    // Strict Mode mounts twice in development; this stops the unmounted
    // first run from writing state after the second has settled.
    return () => { cancelled = true; };
  }, [initialising]);

  const login = useCallback(async (credentials) => {
    const data = await authService.login(credentials);
    writeSessionHint(true);
    setUser(data.user);
    return data.user;
  }, []);

  const register = useCallback(async (payload) => {
    const data = await authService.register(payload);
    writeSessionHint(true);
    setUser(data.user);
    return data.user;
  }, []);

  const logout = useCallback(async () => {
    try {
      await authService.logout();
    } finally {
      // Clear locally even if the request failed — the cookie expires anyway.
      writeSessionHint(false);
      setUser(null);
    }
  }, []);

  const updateProfile = useCallback(async (payload) => {
    const data = await authService.updateProfile(payload);
    setUser(data.user);
    return data.user;
  }, []);

  /* Memoised so consumers don't re-render every time this provider does.
     Without it the value object is a new reference on every render. */
  const value = useMemo(
    () => ({
      user,
      initialising,
      isAuthenticated: Boolean(user),
      isAdmin: user?.role === 'admin',
      login, register, logout, updateProfile,
    }),
    [user, initialising, login, register, logout, updateProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
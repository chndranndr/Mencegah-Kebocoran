"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  authApi,
  getStoredToken,
  setStoredToken,
  setUnauthorizedListener,
} from "./api";
import type { Currency, UserDto } from "./types";

export type AuthStatus = "loading" | "authenticated" | "unauthenticated";

export interface AuthContextValue {
  user: UserDto | null;
  token: string | null;
  status: AuthStatus;
  login: (email: string, password: string) => Promise<UserDto>;
  register: (params: {
    email: string;
    password: string;
    default_currency?: Currency;
    closing_day?: number;
  }) => Promise<UserDto>;
  logout: () => void;
  refreshUser: () => Promise<UserDto | null>;
  setUser: (user: UserDto) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUserState] = useState<UserDto | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [status, setStatus] = useState<AuthStatus>("loading");

  const logout = useCallback(() => {
    setStoredToken(null);
    setToken(null);
    setUserState(null);
    setStatus("unauthenticated");
  }, []);

  useEffect(() => {
    setUnauthorizedListener(logout);
    return () => {
      setUnauthorizedListener(null);
    };
  }, [logout]);

  useEffect(() => {
    let active = true;
    const saved = getStoredToken();
    if (!saved) {
      queueMicrotask(() => {
        if (active) setStatus("unauthenticated");
      });
      return () => {
        active = false;
      };
    }

    queueMicrotask(() => {
      if (active) setToken(saved);
    });
    authApi
      .me()
      .then((res) => {
        if (!active) return;
        setUserState(res.user);
        setStatus("authenticated");
      })
      .catch(() => {
        if (!active) return;
        setStoredToken(null);
        setToken(null);
        setUserState(null);
        setStatus("unauthenticated");
      });

    return () => {
      active = false;
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const res = await authApi.login({ email, password });
    setStoredToken(res.token);
    setToken(res.token);
    setUserState(res.user);
    setStatus("authenticated");
    return res.user;
  }, []);

  const register = useCallback(
    async (params: {
      email: string;
      password: string;
      default_currency?: Currency;
      closing_day?: number;
    }) => {
      const res = await authApi.register(params);
      setStoredToken(res.token);
      setToken(res.token);
      setUserState(res.user);
      setStatus("authenticated");
      return res.user;
    },
    [],
  );

  const refreshUser = useCallback(async (): Promise<UserDto | null> => {
    const saved = getStoredToken();
    if (!saved) {
      logout();
      return null;
    }
    try {
      const res = await authApi.me();
      setUserState(res.user);
      setStatus("authenticated");
      return res.user;
    } catch {
      logout();
      return null;
    }
  }, [logout]);

  const setUser = useCallback((nextUser: UserDto) => {
    setUserState(nextUser);
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      token,
      status,
      login,
      register,
      logout,
      refreshUser,
      setUser,
    }),
    [user, token, status, login, register, logout, refreshUser, setUser],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth harus digunakan di dalam AuthProvider.");
  }
  return ctx;
}

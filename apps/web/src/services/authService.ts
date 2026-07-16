import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export type Vertical = "healthcare" | "legal" | "accounting" | "real_estate" | "education";

export interface Tenant {
  id: string;
  name: string;
  slug: string;
  vertical: Vertical;
}

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  role: "owner" | "admin" | "operator" | "viewer";
  tenant: Tenant;
}

export interface AuthSession {
  user: SessionUser;
  token: string;
}

const TOKEN_KEY = "avp.token";
const USER_KEY = "avp.user";

const mockUser: SessionUser = {
  id: "u_001",
  name: "Ana Martins",
  email: "ana@clinicaviver.com",
  role: "owner",
  tenant: {
    id: "t_001",
    name: "Clínica Viver",
    slug: "clinica-viver",
    vertical: "healthcare",
  },
};

export const authService = {
  async login(email: string, _password: string): Promise<AuthSession> {
    if (USE_MOCKS) {
      const session: AuthSession = {
        user: { ...mockUser, email: email || mockUser.email },
        token: "mock-token-" + Math.random().toString(36).slice(2),
      };
      localStorage.setItem(TOKEN_KEY, session.token);
      localStorage.setItem(USER_KEY, JSON.stringify(session.user));
      return mockDelay(session, 600);
    }
    const session = await apiFetch<AuthSession>("/auth/login", {
      method: "POST",
      body: { email, password: _password },
    });
    localStorage.setItem(TOKEN_KEY, session.token);
    localStorage.setItem(USER_KEY, JSON.stringify(session.user));
    return session;
  },

  logout() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  },

  getSession(): AuthSession | null {
    if (typeof window === "undefined") return null;
    const token = localStorage.getItem(TOKEN_KEY);
    const raw = localStorage.getItem(USER_KEY);
    if (!token || !raw) return null;
    try {
      return { token, user: JSON.parse(raw) as SessionUser };
    } catch {
      return null;
    }
  },

  isAuthenticated(): boolean {
    return Boolean(this.getSession());
  },
};

import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export type UserRole = "admin" | "operator";
export type UserStatus = "active" | "inactive" | "invited";

export interface TeamMember {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
}

export interface InviteResult {
  user: TeamMember;
  tempPassword: string;
}

const mocks: TeamMember[] = [
  { id: "u_001", name: "Admin Demo", email: "admin@demo.com", role: "admin", status: "active", createdAt: "2026-01-01T00:00:00Z" },
  { id: "u_002", name: "Dra. Helena Costa", email: "helena@demo.com", role: "operator", status: "active", createdAt: "2026-02-10T00:00:00Z" },
  { id: "u_003", name: "Dr. Júlio Alves", email: "julio@demo.com", role: "operator", status: "invited", createdAt: "2026-06-01T00:00:00Z" },
];

export const teamService = {
  async list(): Promise<TeamMember[]> {
    if (USE_MOCKS) return mockDelay([...mocks]);
    return apiFetch<TeamMember[]>("/users");
  },

  async invite(name: string, email: string, role: UserRole): Promise<InviteResult> {
    if (USE_MOCKS) {
      const user: TeamMember = { id: `u_${Date.now()}`, name, email, role, status: "invited", createdAt: new Date().toISOString() };
      mocks.push(user);
      return mockDelay({ user, tempPassword: "mock123456" });
    }
    return apiFetch<InviteResult>("/users/invite", { method: "POST", body: { name, email, role } });
  },

  async updateStatus(id: string, status: "ACTIVE" | "INACTIVE"): Promise<TeamMember> {
    if (USE_MOCKS) {
      const m = mocks.find((u) => u.id === id);
      if (m) m.status = status.toLowerCase() as UserStatus;
      return mockDelay(m!);
    }
    return apiFetch<TeamMember>(`/users/${id}/status`, { method: "PATCH", body: { status } });
  },

  async updateRole(id: string, role: UserRole): Promise<TeamMember> {
    if (USE_MOCKS) {
      const m = mocks.find((u) => u.id === id);
      if (m) m.role = role;
      return mockDelay(m!);
    }
    return apiFetch<TeamMember>(`/users/${id}/role`, { method: "PATCH", body: { role } });
  },
};

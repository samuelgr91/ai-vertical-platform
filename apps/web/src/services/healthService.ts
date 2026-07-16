import { apiFetch } from "./api";

export type HealthResponse = {
  status: string;
  service: string;
  timestamp: string;
};

export function getHealth() {
  return apiFetch<HealthResponse>("/health");
}
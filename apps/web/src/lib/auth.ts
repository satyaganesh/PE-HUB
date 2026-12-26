const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

// Note: HttpOnly cookies cannot be set or read from client-side JS. The token is
// stored in a regular cookie (SameSite=Lax) to move it out of localStorage. True
// HttpOnly storage requires the API to issue a Set-Cookie header and read the JWT
// from the Cookie header (backend work, not frontend).
export function getToken(): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(/(?:^|; )\s*access_token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function setToken(token: string, maxAgeSeconds: number): void {
  if (typeof document === 'undefined') return;
  document.cookie = `access_token=${encodeURIComponent(token)}; Max-Age=${maxAgeSeconds}; Path=/; SameSite=Lax`;
}

export function removeToken(): void {
  if (typeof document === 'undefined') return;
  document.cookie = `access_token=; Max-Age=0; Path=/; SameSite=Lax`;
}

export { API_BASE };

export interface ApiUser {
  id: string;
  email: string;
  name?: string;
}

export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (init?.headers) {
    const h = init.headers as Record<string, string>;
    Object.assign(headers, h);
  }
  return fetch(`${API_BASE}${path}`, { ...init, headers, credentials: 'include' });
}

export async function apiJson<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(text || `Request failed with status ${res.status}`);
  }
  return (await res.json()) as T;
}

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

export { API_BASE };

export interface ApiUser {
  id: string;
  email: string;
  name?: string;
}

export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {};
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

// Token management removed — backend issues HttpOnly cookies.
// No JavaScript access to authentication credentials.
export function getToken(): null { return null; }
export function setToken(_token: string, _maxAgeSeconds: number): void {}
export function removeToken(): void {}

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

export { API_BASE };

export interface ApiUser {
  id: string;
  email: string;
  name?: string;
}

function getCsrfToken(): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(/(?:^|; )\s*csrf_token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {};
  if (init?.headers) {
    const h = init.headers as Record<string, string>;
    Object.assign(headers, h);
  }

  const method = (init?.method ?? 'GET').toUpperCase();
  if (UNSAFE_METHODS.has(method)) {
    const csrf = getCsrfToken();
    if (csrf) headers['X-CSRF-Token'] = csrf;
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
export function getToken(): null { return null; }
export function setToken(_token: string, _maxAgeSeconds: number): void {}
export function removeToken(): void {}

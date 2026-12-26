import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, waitFor, act } from '@testing-library/react';
import { AuthProvider, useAuth } from '@/contexts/AuthContext';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const TestComponent = () => {
  const { user, token, loading, login, logout } = useAuth();
  return (
    <div>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="user">{user?.email ?? 'none'}</span>
      <span data-testid="token">{token ?? 'none'}</span>
      <button onClick={() => login('tok-abc', { id: '1', email: 'a@b.com' })}>login</button>
      <button onClick={logout}>logout</button>
    </div>
  );
};

const renderWithAuth = () => {
  return render(
    <AuthProvider>
      <TestComponent />
    </AuthProvider>,
  );
};

describe('AuthContext', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    document.cookie = 'access_token=; Max-Age=0; Path=/; SameSite=Lax';
  });

  afterEach(() => {
    document.cookie = 'access_token=; Max-Age=0; Path=/; SameSite=Lax';
    vi.restoreAllMocks();
  });

  it('completes session check with no user when no token', async () => {
    const { getByTestId } = renderWithAuth();
    await waitFor(() => {
      expect(getByTestId('loading').textContent).toBe('false');
    });
    expect(getByTestId('user').textContent).toBe('none');
  });

  it('restores session from valid token', async () => {
    document.cookie = 'access_token=valid-token; Path=/';
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: '1', email: 'user@example.com', name: 'User' }),
    });

    const { getByTestId } = renderWithAuth();
    await waitFor(() => {
      expect(getByTestId('loading').textContent).toBe('false');
    });
    expect(getByTestId('user').textContent).toBe('user@example.com');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/auth/me'),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer valid-token' }) }),
    );
  });

  it('clears token on session restoration failure', async () => {
    document.cookie = 'access_token=bad-token; Path=/';
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 });

    const { getByTestId } = renderWithAuth();
    await waitFor(() => {
      expect(getByTestId('loading').textContent).toBe('false');
    });
    expect(getByTestId('user').textContent).toBe('none');
  });

  it('login sets token and user', () => {
    const { getByTestId, getByRole } = renderWithAuth();
    act(() => {
      fireEvent.click(getByRole('button', { name: 'login' }));
    });
    expect(getByTestId('user').textContent).toBe('a@b.com');
    expect(getByTestId('token').textContent).toBe('tok-abc');
    expect(document.cookie).toContain('access_token=tok-abc');
  });

  it('logout clears token and user', async () => {
    document.cookie = 'access_token=valid-token; Path=/';
    mockFetch.mockResolvedValueOnce({ ok: true });

    const { getByTestId, getByRole } = renderWithAuth();
    act(() => {
      fireEvent.click(getByRole('button', { name: 'login' }));
    });
    expect(getByTestId('user').textContent).toBe('a@b.com');

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'logout' }));
    });

    expect(getByTestId('user').textContent).toBe('none');
    expect(getByTestId('token').textContent).toBe('none');
  });
});

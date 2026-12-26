import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, waitFor, act } from '@testing-library/react';
import { AuthProvider, useAuth } from '@/contexts/AuthContext';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const TestComponent = () => {
  const { user, loading, login, logout } = useAuth();
  return (
    <div>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="user">{user?.email ?? 'none'}</span>
      <button onClick={() => login({ id: '1', email: 'a@b.com' })}>login</button>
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
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('completes session check with no user when no session', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 });
    const { getByTestId } = renderWithAuth();
    await waitFor(() => {
      expect(getByTestId('loading').textContent).toBe('false');
    });
    expect(getByTestId('user').textContent).toBe('none');
  });

  it('restores session from valid cookie', async () => {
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
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('login sets user', () => {
    const { getByTestId, getByRole } = renderWithAuth();
    // Wait for initial session check to complete
    waitFor(() => expect(getByTestId('loading').textContent).toBe('false'));
    act(() => {
      fireEvent.click(getByRole('button', { name: 'login' }));
    });
    expect(getByTestId('user').textContent).toBe('a@b.com');
  });

  it('logout clears user', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: '1', email: 'a@b.com' }) });
    mockFetch.mockResolvedValueOnce({ ok: true });

    const { getByTestId, getByRole } = renderWithAuth();
    await waitFor(() => {
      expect(getByTestId('loading').textContent).toBe('false');
    });

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'logout' }));
    });

    expect(getByTestId('user').textContent).toBe('none');
  });
});

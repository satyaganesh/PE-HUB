import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import LogoutPage from '@/app/logout/page';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const mockReplace = vi.fn();
const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace, push: mockPush }),
  usePathname: () => '/logout',
}));

vi.mock('@/lib/auth', () => ({
  getToken: vi.fn(),
  removeToken: vi.fn(),
}));

import { getToken, removeToken } from '@/lib/auth';

const mockGetToken = getToken as ReturnType<typeof vi.fn>;
const mockRemoveToken = removeToken as ReturnType<typeof vi.fn>;

describe('LogoutPage', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockReplace.mockReset();
    mockGetToken.mockReset();
    mockRemoveToken.mockReset();
    vi.restoreAllMocks();
  });

  it('calls logout API when token exists, then clears token and redirects', async () => {
    mockGetToken.mockReturnValue('tok-abc');
    mockFetch.mockResolvedValueOnce({ ok: true });

    render(<LogoutPage />);

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith('http://localhost:3001/auth/logout', {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-abc' },
        credentials: 'include',
      });
    });

    await waitFor(() => {
      expect(mockRemoveToken).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/');
    });
  });

  it('skips logout API when no token, still clears and redirects', async () => {
    mockGetToken.mockReturnValue(null);

    render(<LogoutPage />);

    await waitFor(() => {
      expect(mockFetch).not.toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(mockRemoveToken).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/');
    });
  });

  it('clears token and redirects even when logout API fails', async () => {
    mockGetToken.mockReturnValue('tok-xyz');
    mockFetch.mockRejectedValueOnce(new Error('API down'));

    render(<LogoutPage />);

    await waitFor(() => {
      expect(mockRemoveToken).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/');
    });
  });
});

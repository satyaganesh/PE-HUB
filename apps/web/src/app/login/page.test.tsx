import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, waitFor } from '@testing-library/react';
import LoginPage from '@/app/login/page';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const mockReplace = vi.fn();
const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace, push: mockPush }),
  usePathname: () => '/login',
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: vi.fn(() => ({ login: vi.fn() })),
}));

const renderLogin = () => render(<LoginPage />);

describe('LoginPage', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockReplace.mockReset();
    vi.restoreAllMocks();
    document.cookie = 'access_token=; Max-Age=0; Path=/; SameSite=Lax';
  });

  it('renders login form', () => {
    const { getByLabelText, getByRole } = renderLogin();
    expect(getByLabelText(/email/i)).toBeInTheDocument();
    expect(getByLabelText(/password/i)).toBeInTheDocument();
    expect(getByRole('button', { name: /sign in/i })).toBeInTheDocument();
  });

  it('successful login calls login and redirects to /dashboard', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accessToken: 'tok-123', user: { id: '1', email: 'a@b.com', name: 'A' } }),
    });

    const { getByLabelText, getByRole } = renderLogin();
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'a@b.com' } });
    fireEvent.change(getByLabelText(/password/i), { target: { value: 'password123' } });
    fireEvent.click(getByRole('button', { name: /sign in/i }));

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/dashboard');
    });

    expect(mockFetch).toHaveBeenCalledWith('http://localhost:3001/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', password: 'password123' }),
    });
  });

  it('shows error on invalid credentials', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ message: 'Invalid credentials' }),
    });

    const { getByLabelText, getByRole, findByText } = renderLogin();
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'a@b.com' } });
    fireEvent.change(getByLabelText(/password/i), { target: { value: 'wrong' } });
    fireEvent.click(getByRole('button', { name: /sign in/i }));

    await waitFor(() => {
      expect(mockReplace).not.toHaveBeenCalled();
    });

    const error = await findByText('Invalid credentials');
    expect(error).toBeInTheDocument();
  });

  it('shows error on API failure', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Network error'));

    const { getByLabelText, getByRole, findByText } = renderLogin();
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'a@b.com' } });
    fireEvent.change(getByLabelText(/password/i), { target: { value: 'password123' } });
    fireEvent.click(getByRole('button', { name: /sign in/i }));

    await waitFor(() => {
      expect(findByText).toBeDefined();
    });

    const error = await findByText('Network error');
    expect(error).toBeInTheDocument();
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, waitFor } from '@testing-library/react';
import RegisterPage from '@/app/register/page';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const mockReplace = vi.fn();
const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace, push: mockPush }),
  usePathname: () => '/register',
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: vi.fn(() => ({ login: vi.fn() })),
}));

const renderRegister = () => render(<RegisterPage />);

describe('RegisterPage', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockReplace.mockReset();
    vi.restoreAllMocks();
    document.cookie = 'access_token=; Max-Age=0; Path=/; SameSite=Lax';
  });

  it('renders registration form', () => {
    const { getByLabelText, getByRole } = renderRegister();
    expect(getByLabelText(/full name/i)).toBeInTheDocument();
    expect(getByLabelText(/email/i)).toBeInTheDocument();
    expect(getByLabelText(/password/i)).toBeInTheDocument();
    expect(getByRole('button', { name: /create account/i })).toBeInTheDocument();
  });

  it('successful registration calls login and redirects to /dashboard', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accessToken: 'tok-456', user: { id: '2', email: 'new@b.com', name: 'New' } }),
    });

    const { getByLabelText, getByRole } = renderRegister();
    fireEvent.change(getByLabelText(/full name/i), { target: { value: 'New User' } });
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'new@b.com' } });
    fireEvent.change(getByLabelText(/password/i), { target: { value: 'password123' } });
    fireEvent.click(getByRole('button', { name: /create account/i }));

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith('/dashboard');
    });

    expect(mockFetch).toHaveBeenCalledWith('http://localhost:3001/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'new@b.com', password: 'password123', name: 'New User' }),
    });
  });

  it('shows error on registration failure', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ message: 'Email already registered' }),
    });

    const { getByLabelText, getByRole, findByText } = renderRegister();
    fireEvent.change(getByLabelText(/full name/i), { target: { value: 'User' } });
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'existing@b.com' } });
    fireEvent.change(getByLabelText(/password/i), { target: { value: 'password123' } });
    fireEvent.click(getByRole('button', { name: /create account/i }));

    await waitFor(() => {
      expect(mockReplace).not.toHaveBeenCalled();
    });

    const error = await findByText('Email already registered');
    expect(error).toBeInTheDocument();
  });

  it('shows error on API failure', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Network error'));

    const { getByLabelText, getByRole, findByText } = renderRegister();
    fireEvent.change(getByLabelText(/full name/i), { target: { value: 'User' } });
    fireEvent.change(getByLabelText(/email/i), { target: { value: 'new@b.com' } });
    fireEvent.change(getByLabelText(/password/i), { target: { value: 'password123' } });
    fireEvent.click(getByRole('button', { name: /create account/i }));

    const error = await findByText('Network error');
    expect(error).toBeInTheDocument();
  });
});

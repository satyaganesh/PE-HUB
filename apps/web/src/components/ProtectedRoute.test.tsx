import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ProtectedRoute } from '@/components/ProtectedRoute';

const mockReplace = vi.fn();
const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace, push: mockPush }),
  usePathname: () => '/',
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: vi.fn(),
}));

import { useAuth } from '@/contexts/AuthContext';

const mockUseAuth = useAuth as ReturnType<typeof vi.fn>;

const TestChildren = () => <div data-testid="children">Protected content</div>;

describe('ProtectedRoute', () => {
  beforeEach(() => {
    mockReplace.mockReset();
    mockPush.mockReset();
    mockUseAuth.mockReset();
  });

  it('renders null while loading', () => {
    mockUseAuth.mockReturnValue({ user: null, loading: true });
    const { queryByTestId } = render(
      <ProtectedRoute>
        <TestChildren />
      </ProtectedRoute>,
    );
    expect(queryByTestId('children')).toBeNull();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('renders null when not authenticated and not loading', () => {
    mockUseAuth.mockReturnValue({ user: null, loading: false });
    const { queryByTestId } = render(
      <ProtectedRoute>
        <TestChildren />
      </ProtectedRoute>,
    );
    expect(queryByTestId('children')).toBeNull();
    expect(mockReplace).toHaveBeenCalledWith('/login');
  });

  it('renders children when authenticated', () => {
    mockUseAuth.mockReturnValue({ user: { id: '1', email: 'a@b.com' }, loading: false });
    const { getByTestId } = render(
      <ProtectedRoute>
        <TestChildren />
      </ProtectedRoute>,
    );
    expect(getByTestId('children')).toBeInTheDocument();
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

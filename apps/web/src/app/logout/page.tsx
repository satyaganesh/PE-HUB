'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { getToken, removeToken } from '@/lib/auth';

export default function LogoutPage() {
  const router = useRouter();

  useEffect(() => {
    let mounted = true;
    (async () => {
      const token = getToken();
      if (token) {
        try {
          await fetch('http://localhost:3001/auth/logout', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            credentials: 'include',
          });
        } catch {
          // Ignore network errors; clear local state regardless.
        }
      }
      if (mounted) {
        removeToken();
        router.replace('/');
      }
    })();
    return () => {
      mounted = false;
    };
  }, [router]);

  return null;
}

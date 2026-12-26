'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useAuth } from '@/contexts/AuthContext';
import { listOrganizations, type Organization } from '@/lib/api';

interface OrgSelectorProps {
  onSelect: (org: Organization) => void;
  currentOrg: Organization | null;
}

export function OrgSelector({ onSelect, currentOrg }: OrgSelectorProps) {
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let mounted = true;
    listOrganizations()
      .then((data) => { if (mounted) setOrgs(data); })
      .catch(() => { if (mounted) setOrgs([]); })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, []);

  if (loading) return null;

  return (
    <div className="relative w-full">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center justify-between px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-black dark:text-white hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
      >
        <span className="text-sm font-medium truncate">
          {currentOrg?.name ?? 'Select organization'}
        </span>
        <span className={`ml-2 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}>
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
          </svg>
        </span>
      </button>
      {open && (
        <div className="absolute z-50 mt-2 w-full rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-lg">
          {orgs.length === 0 ? (
            <div className="px-3 py-2 text-sm text-zinc-500 dark:text-zinc-400">No organizations</div>
          ) : (
            <ul>
              {orgs.map((org) => (
                <li key={org.id}>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect(org);
                      setOpen(false);
                    }}
                    className={`w-full flex items-center px-3 py-2 text-sm ${
                      currentOrg?.id === org.id
                        ? 'bg-zinc-100 dark:bg-zinc-800 text-black dark:text-white'
                        : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    {org.name}
                    <span className="ml-auto text-xs text-zinc-500 dark:text-zinc-500">{org.role}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

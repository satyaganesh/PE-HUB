import { validateDestination } from './ssrf-validator';

export interface RedirectPolicy {
  maxRedirects: number;
  allowRedirects: boolean;
}

export const DEFAULT_REDIRECT_POLICY: RedirectPolicy = {
  maxRedirects: 5,
  allowRedirects: true,
};

export interface RedirectValidationResult {
  allowed: boolean;
  reason?: string;
  finalUrl?: string;
  redirectCount: number;
}

export async function validateRedirectChain(
  initialUrl: string,
  policy: RedirectPolicy = DEFAULT_REDIRECT_POLICY,
): Promise<RedirectValidationResult> {
  let currentUrl = initialUrl;
  let redirectCount = 0;
  const visited = new Set<string>();

  while (redirectCount < policy.maxRedirects) {
    if (visited.has(currentUrl)) {
      return { allowed: false, reason: 'redirect_loop', redirectCount };
    }
    visited.add(currentUrl);

    let parsed: globalThis.URL;
    try {
      parsed = new globalThis.URL(currentUrl);
    } catch {
      return { allowed: false, reason: 'invalid_url', redirectCount };
    }

    // Validate destination
    const result = await validateDestination(parsed.hostname);
    if (!result.allowed) {
      return { allowed: false, reason: `redirect_blocked: ${result.reason}`, redirectCount };
    }

    // In a real implementation, we would fetch and follow redirects here.
    // For validation purposes, we return the validated URL.
    // The actual redirect following would re-validate each destination.
    return { allowed: true, finalUrl: currentUrl, redirectCount };
  }

  return { allowed: false, reason: 'too_many_redirects', redirectCount };
}

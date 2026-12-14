import type { NextConfig } from 'next';

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  {
    // Script and style sources are not restricted yet: Next.js inlines its bootstrap script, so a
    // strict policy needs per-request nonces. See "Known limitations" in the README.
    key: 'Content-Security-Policy',
    value:
      "base-uri 'self'; form-action 'self' https://checkout.stripe.com; frame-ancestors 'none'; object-src 'none'",
  },
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  typedRoutes: true,
  // Otherwise `next dev` writes an AGENTS.md into the repository.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // The development server would print the arguments of server actions, such as a sign-in token.
  logging: { serverFunctions: false },
  headers: () =>
    Promise.resolve([
      { source: '/:path*', headers: securityHeaders },
      {
        // Not `no-referrer`: browsers would then send `Origin: null`, which the CSRF check refuses.
        source: '/portal/:path*',
        headers: [{ key: 'Referrer-Policy', value: 'same-origin' }],
      },
    ]),
};

export default nextConfig;

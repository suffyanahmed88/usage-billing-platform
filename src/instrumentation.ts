/** Runs once when the server starts, so a bad configuration stops it before it takes traffic. */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { getEnv } = await import('@/config/env');
    getEnv();
  }
}

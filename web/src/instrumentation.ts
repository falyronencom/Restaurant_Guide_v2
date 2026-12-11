/*
 * Next calls register() once, as the site starts and before it takes requests
 * (next/dist/docs, 02-guides/instrumentation.md). What register() throws keeps
 * the site from starting — so it throws nothing.
 */
export async function register(): Promise<void> {
  // The condition is known at the build, as in the guide: nothing of this is
  // compiled for the edge, which has no node:diagnostics_channel, or works in
  // `next dev`, whose page refresh is a connection the limit would close.
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NODE_ENV === 'production') {
    try {
      const { limitRequestTime } = await import('./lib/request-time-limit');
      limitRequestTime();
    } catch (error) {
      console.error('[request-time-limit] off:', error instanceof Error ? error.message : error);
    }
  }
}

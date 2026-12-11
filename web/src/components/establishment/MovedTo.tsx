'use client';

import { useEffect, useRef } from 'react';
import { useRouter, useServerInsertedHTML } from 'next/navigation';

/** How long the browser has for the refresh in the HTML before the page goes on by itself. */
export const REFRESH_MS = 2000;

/*
 * A foreign address of a card sends the visitor on to the card's own: one who
 * opened it — by an instant refresh in the HTML, which works without scripts;
 * one who came by a link of the site — by a replace of the address. Back
 * returns past the foreign address either way.
 *
 * Not redirect() of next/navigation: on a page that is kept (ISR) Next 16.4
 * turns it into a status and a Location of its own making — two of them on the
 * first answer, and none when a kept page became a redirect in the background.
 */
export function MovedTo({ path }: { path: string }) {
  const router = useRouter();
  const sent = useRef(false);

  // In the server's HTML only: put into a live document, the tag would reload it.
  useServerInsertedHTML(() => {
    if (sent.current) return null;
    sent.current = true;
    return <meta httpEquiv='refresh' content={`0;url=${path}`} />;
  });

  useEffect(() => {
    // The refresh is in the document: the browser is on its way, and a replace
    // on top of it would ask for the page twice — and count a second view.
    const opened = document.querySelector('meta[http-equiv="refresh"]') !== null;
    const timer = setTimeout(() => router.replace(path), opened ? REFRESH_MS : 0);
    return () => clearTimeout(timer);
  }, [router, path]);

  return null;
}

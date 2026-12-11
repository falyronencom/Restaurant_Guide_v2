/*
 * MovedTo — what a card's foreign address sends the visitor on with: an
 * instant refresh in the server's HTML (it works without scripts), and a
 * replace of the history entry (Back does not return to the foreign address)
 * for one who came by a link of the site. Never both at once: each asks for
 * the own page, and the card would get two views.
 */
import { act, render } from '@testing-library/react';
import { ServerInsertedHTMLContext } from 'next/navigation';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { MovedTo } from '@/components/establishment/MovedTo';

const router = { push: jest.fn(), replace: jest.fn() };
jest.mock('next/navigation', () => ({
  ...jest.requireActual('next/navigation'),
  useRouter: () => router,
}));

const PATH = '/minsk/restaurants/kofe-taym/reviews?page=3';

const refreshes = () => document.querySelectorAll('meta[http-equiv="refresh"]');
const pass = (ms: number) => act(() => jest.advanceTimersByTime(ms));

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});

afterEach(() => {
  jest.useRealTimers();
  refreshes().forEach((tag) => tag.remove());
});

describe('in the server’s HTML', () => {
  it('is one instant refresh to the address, however many times Next flushes', () => {
    const inserts: Array<() => ReactNode> = [];
    const body = renderToStaticMarkup(
      <ServerInsertedHTMLContext.Provider value={(insert) => inserts.push(insert)}>
        <MovedTo path={PATH} />
      </ServerInsertedHTMLContext.Provider>,
    );
    const flush = () => inserts.map((insert) => renderToStaticMarkup(<>{insert()}</>)).join('');

    expect(flush()).toBe(`<meta http-equiv="refresh" content="0;url=${PATH}"/>`);
    expect(flush()).toBe('');
    expect(body).toBe('');
  });
});

describe('come to by a link of the site', () => {
  it('replaces the address at once, and once', () => {
    const { rerender } = render(<MovedTo path={PATH} />);
    pass(0);
    expect(router.replace).toHaveBeenCalledTimes(1);

    rerender(<MovedTo path={PATH} />);
    pass(10_000);

    expect(router.replace).toHaveBeenCalledTimes(1);
    expect(router.replace).toHaveBeenCalledWith(PATH);
    expect(router.push).not.toHaveBeenCalled();
  });

  it('puts no refresh into the live document: it would load the page a second time', () => {
    render(<MovedTo path={PATH} />);

    expect(refreshes()).toHaveLength(0);
  });
});

describe('opened by its address, the refresh in the document', () => {
  beforeEach(() => {
    const tag = document.createElement('meta');
    tag.httpEquiv = 'refresh';
    tag.content = `0;url=${PATH}`;
    document.head.append(tag);
  });

  it('leaves the going to the browser', () => {
    const { unmount } = render(<MovedTo path={PATH} />);
    pass(1_900);
    unmount();
    pass(10_000);

    expect(router.replace).not.toHaveBeenCalled();
  });

  it('goes by itself where the browser did not', () => {
    render(<MovedTo path={PATH} />);
    pass(2_000);

    expect(router.replace).toHaveBeenCalledTimes(1);
    expect(router.replace).toHaveBeenCalledWith(PATH);
  });
});

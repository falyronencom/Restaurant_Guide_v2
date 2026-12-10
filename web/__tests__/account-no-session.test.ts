/**
 * @jest-environment node
 */
/*
 * A visitor whose session is gone: neither rg_at nor rg_rt, rg_user maybe
 * still there. The account calls that read a body refuse such a request
 * before they read it (lib/partner/request-body refuseWithoutSession,
 * 10.12.2026); until then the operation was reached, and it answered. The
 * person must see no difference: the island goes by the code alone
 * (NO_SESSION → /login), and the cookies stay as they were. Pinned against
 * the real operations and the real session layer — the day one of them does
 * something for such a visitor (clears rg_user, say), the early refusal would
 * skip it, and this turns red.
 */
const jar = { get: jest.fn(), set: jest.fn(), delete: jest.fn() };

jest.mock('next/headers', () => ({ cookies: jest.fn(async () => jar) }));
jest.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => body,
    }),
  },
}));
jest.mock('@/lib/api/client', () => ({ serverFetch: jest.fn() }));

import { POST as deletePost } from '@/app/api/account/delete/route';
import { POST as favoritesListPost } from '@/app/api/account/favorites/list/route';
import { POST as profileUpdatePost } from '@/app/api/account/profile/update/route';
import { deleteAccount, loadFavorites, updateProfile } from '@/lib/account/operations';
import { serverFetch } from '@/lib/api/client';

const USER = JSON.stringify({ id: 'u1', email: 'v@example.by', name: 'Анна', role: 'user', avatarUrl: null });

beforeEach(() => {
  jest.clearAllMocks();
  jar.get.mockImplementation((name: string) => (name === 'rg_user' ? { value: USER } : undefined));
});

it.each([
  ['favorites list', favoritesListPost, { page: 1 }, () => loadFavorites(1)],
  ['profile update', profileUpdatePost, { name: 'Анна' }, () => updateProfile('Анна')],
  ['account deletion', deletePost, { confirmation: 'УДАЛИТЬ' }, () => deleteAccount('УДАЛИТЬ')],
] as const)('%s: the early refusal says what the operation says, which does nothing besides', async (_call, post, body, operation) => {
  const request = new Request('http://localhost:3000/api/account', {
    method: 'POST',
    headers: {
      origin: 'http://localhost:3000',
      host: 'localhost:3000',
      cookie: `rg_user=${encodeURIComponent(USER)}`,
    },
    body: JSON.stringify(body),
  });
  const refusal = await post(request);
  expect(refusal.status).toBe(401); // the early one: the operation's answer goes out with 200
  expect(await refusal.json()).toEqual({ ok: false, code: 'NO_SESSION' });

  expect(await operation()).toEqual({ ok: false, code: 'NO_SESSION' });
  expect(jar.set).not.toHaveBeenCalled();
  expect(jar.delete).not.toHaveBeenCalled();
  expect(serverFetch).not.toHaveBeenCalled();
});

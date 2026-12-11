/**
 * One mailbox — one key, however its address is written. For comparing people
 * only: «one person, one review» (services/reviewAuthorMarks.js) and a blocked
 * person coming back (services/blockedPersonMarks.js). It is not the form
 * accounts are stored or signed in by (validators/authValidation.js,
 * services/authService.js) — those keep the address as they always have.
 *
 *   - letter case and surrounding spaces aside;
 *   - a «+tag» dropped, at any provider: ivan+1@example.com and
 *     ivan@example.com receive in one mailbox. A mail system where «+» is part
 *     of the login is a rarity, and the cost there is one review of one place —
 *     or a new account, if the neighbour was blocked and then deleted;
 *   - Gmail: dots do not count, googlemail.com is gmail.com;
 *   - Yandex: its domains listed below are one, a dot and a hyphen in the login
 *     are one character (Yandex ID help, «Регистрация аккаунта»). The domains
 *     are those the registration already rewrites to yandex.ru (validator's
 *     normalizeEmail); a sign-in through Yandex does not rewrite them, so one
 *     mailbox may stand in users.email in two forms.
 *
 * Nothing else is guessed: two spellings stay two mailboxes, for a wrong «the
 * same» refuses an innocent person.
 */

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
const YANDEX_DOMAINS = new Set(['yandex.ru', 'yandex.by', 'yandex.com', 'yandex.kz', 'yandex.ua', 'ya.ru']);

/**
 * @param {*} email
 * @returns {string|null} the key, or null when the value is not an address
 */
export const mailboxKey = (email) => {
  if (typeof email !== 'string') return null;
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  if (at < 1 || at === address.length - 1) return null;

  let login = address.slice(0, at);
  let domain = address.slice(at + 1);

  // A login that starts with «+» is the login itself: Yandex takes a phone
  // number in its place.
  const plus = login.indexOf('+');
  if (plus > 0) login = login.slice(0, plus);

  if (GMAIL_DOMAINS.has(domain)) {
    login = login.replace(/\./g, '');
    domain = 'gmail.com';
  } else if (YANDEX_DOMAINS.has(domain)) {
    login = login.replace(/\./g, '-');
    domain = 'yandex.ru';
  }

  return login === '' ? null : `${login}@${domain}`;
};

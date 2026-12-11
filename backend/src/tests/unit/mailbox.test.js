/* eslint-env jest */
/* eslint comma-dangle: 0 */
/**
 * Один ящик — один ключ, как бы ни был записан адрес (utils/mailbox.js).
 * Ключи — литералами: по ним узнают человека, который вернулся.
 */

import { mailboxKey } from '../../utils/mailbox.js';

describe('mailboxKey — один ящик, один ключ', () => {
  test.each([
    ['регистр и пробелы', '  Ivan@Mail.RU ', 'ivan@mail.ru'],
    ['метка после «+»', 'ivan+cafe@tut.by', 'ivan@tut.by'],
    ['Gmail: метка и точки', 'Ivan.Petrov+1@gmail.com', 'ivanpetrov@gmail.com'],
    ['googlemail.com — тот же Gmail', 'ivan.petrov@googlemail.com', 'ivanpetrov@gmail.com'],
    ['Яндекс: ya.ru', 'ivan@ya.ru', 'ivan@yandex.ru'],
    ['Яндекс: yandex.by', 'ivan@yandex.by', 'ivan@yandex.ru'],
    ['Яндекс: yandex.com', 'ivan@yandex.com', 'ivan@yandex.ru'],
    ['Яндекс: yandex.kz', 'ivan@yandex.kz', 'ivan@yandex.ru'],
    ['Яндекс: yandex.ua', 'ivan@yandex.ua', 'ivan@yandex.ru'],
    ['Яндекс: точка в логине', 'ivan.petrov@yandex.ru', 'ivan-petrov@yandex.ru'],
    ['Яндекс: дефис в логине', 'ivan-petrov@yandex.ru', 'ivan-petrov@yandex.ru'],
    ['Яндекс: метка', 'ivan.petrov+cafe@ya.ru', 'ivan-petrov@yandex.ru'],
    ['Яндекс: номер телефона вместо логина — не метка', '+375291234567@yandex.by', '+375291234567@yandex.ru'],
  ])('%s: %s → %s', (_name, email, key) => {
    expect(mailboxKey(email)).toBe(key);
  });

  test.each([
    ['точка у чужого сервиса', 'ivan.petrov@mail.ru', 'ivanpetrov@mail.ru'],
    ['дефис у чужого сервиса', 'ivan-petrov@mail.ru', 'ivan.petrov@mail.ru'],
    ['разные домены Mail.ru', 'ivan@mail.ru', 'ivan@list.ru'],
    ['Gmail и Яндекс', 'ivan@gmail.com', 'ivan@yandex.ru'],
    ['домен, похожий на Яндекс', 'ivan@yandex.ru', 'ivan@notyandex.ru'],
  ])('разные ящики остаются разными — %s', (_name, one, other) => {
    expect(mailboxKey(one)).not.toBe(mailboxKey(other));
  });

  test.each([[null], [undefined], [''], ['ivan'], ['@mail.ru'], ['ivan@'], ['...@gmail.com'], [42]])(
    'не адрес: %p — ключа нет',
    (value) => {
      expect(mailboxKey(value)).toBeNull();
    },
  );
});

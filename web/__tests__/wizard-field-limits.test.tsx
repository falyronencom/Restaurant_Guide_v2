/**
 * Пределы длины полей карточки (V5, А5; 11.12.2026). Без предела в поле помещался
 * текст любой длины, и отказ сервера — или сайта, по размеру тела — приходил на
 * всё сохранение. Числа — из директивы V5, §3: улица и дом вместе с запятой
 * между ними — 500 знаков, столько сервер принимает в адресе.
 */
import { render, screen } from '@testing-library/react';

import { AddressSection } from '@/components/cabinet/wizard/AddressSection';
import { BasicInfoSection } from '@/components/cabinet/wizard/BasicInfoSection';
import { emptyForm } from '@/lib/partner/form';

it.each([
  ['Улица', 450],
  ['Дом', 48],
  ['Телефон', 30],
  ['Email', 254],
  ['Сайт или соцсеть', 255],
])('«%s» — не длиннее %i знаков', (label, max) => {
  const props = { form: emptyForm(), patch: jest.fn() };
  render(
    <>
      <BasicInfoSection {...props} />
      <AddressSection {...props} />
    </>,
  );

  expect(screen.getByLabelText(label)).toHaveAttribute('maxlength', String(max));
});

it('адрес длиннее предела, который сервер уже хранит, поле показывает целиком', () => {
  const long = 'ж'.repeat(500);
  render(<AddressSection form={{ ...emptyForm(), street: long }} patch={jest.fn()} />);

  expect(screen.getByLabelText('Улица')).toHaveValue(long);
});

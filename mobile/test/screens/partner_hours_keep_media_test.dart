import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:restaurant_guide_mobile/models/partner_registration.dart';
import 'package:restaurant_guide_mobile/providers/partner_dashboard_provider.dart';
import 'package:restaurant_guide_mobile/screens/partner/edit_establishment_screen.dart';
import 'package:restaurant_guide_mobile/screens/partner/partner_registration_screen.dart';
import 'package:restaurant_guide_mobile/services/account_scope.dart';

import '../support/wire_stand.dart';

/// «Время работы» → «Сохранить» → «Медиа»: раздел открывается с прежними фото,
/// меню, PDF и обложкой.
///
/// Ответ сервера на сохранение — строка таблицы заведений: фото, файлов меню,
/// обложки и юридических данных в нём нет (`establishmentModel.js`, RETURNING).
/// Приложение клало его на место открытой карточки, и «Медиа» открывалась
/// пустой; партнёр загружал всё заново, и сервер стирал прежнее вместе с
/// распознанными блюдами.
///
/// Экраны, провайдеры, сервис и `ApiClient` исполняются целиком; подменён
/// только транспорт.
const _id = '11111111-2222-3333-4444-555555555555';

const _cloud = 'https://res.cloudinary.com/demo/image/upload';
const _cover = '$_cloud/v1/establishments/temp/u1/interior/cover';
const _hall = '$_cloud/v1/establishments/temp/u1/interior/hall';
const _menuA = '$_cloud/v1/establishments/temp/u1/menu/a';
const _menuPdf = '$_cloud/v1/establishments/temp/u1/menu_pdf/card.pdf';

/// Фото меню, добавленное с компьютера после того, как карточку открыли на
/// телефоне.
const _fromSite = '$_cloud/v3/establishments/temp/u1/menu/from_site';

const _day = {'is_open': true, 'open': '10:00', 'close': '22:00'};

/// Строка таблицы заведений — то, чем сервер отвечает на сохранение.
const _row = <String, dynamic>{
  'id': _id,
  'name': 'Кофейня у моста',
  'status': 'active',
  'categories': ['Кофейня'],
  'cuisines': ['Европейская'],
  'city': 'Минск',
  'address': 'Немига, 1',
  'latitude': '53.9',
  'longitude': '27.55',
  'price_range': r'$$',
  'working_hours': {
    'monday': _day,
    'tuesday': _day,
    'wednesday': _day,
    'thursday': _day,
    'friday': _day,
    'saturday': _day,
    'sunday': _day,
  },
  'created_at': '2026-10-01T10:00:00.000Z',
  'updated_at': '2026-10-01T10:00:00.000Z',
};

/// То, что к строке добавляет чтение карточки партнёром (`getEstablishmentById`).
const _readExtras = <String, dynamic>{
  'primary_photo': {'url': _cover, 'thumbnail_url': _cover},
  'interior_photos': [_cover, _hall],
  'menu_photos': [_menuA, _menuPdf],
  'legal_name': 'ООО «Мост»',
  'unp': '123456789',
  'contact_person': 'Анна',
  'contact_email': 'anna@example.com',
};

void main() {
  /// Что несёт ответ на сохранение сверх строки таблицы. Нынешний сервер —
  /// ничего.
  late Map<String, dynamic> saveExtras;
  late StubAdapter wire;

  setUp(() {
    AccountScope.debugReset();
    saveExtras = {};
    wire = installWireStand((o) {
      if (o.method == 'GET' && o.uri.path.endsWith('/partner/establishments')) {
        return jsonBody({
          'success': true,
          'data': {
            'establishments': [
              {
                ..._row,
                'primary_photo': {'url': _cover, 'thumbnail_url': _cover},
              },
            ],
          },
        });
      }
      return jsonBody({
        'success': true,
        'data': {
          'establishment': {
            ..._row,
            ...(o.method == 'GET' ? _readExtras : saveExtras),
          },
        },
      });
    });
  });

  List<Map<String, dynamic>> puts() => [
        for (final o in wire.requests)
          if (o.method == 'PUT') o.data as Map<String, dynamic>,
      ];

  Future<void> tapText(WidgetTester tester, String text) async {
    final target = find.text(text);
    await tester.ensureVisible(target);
    await tester.pumpAndSettle();
    await tester.tap(target);
    await tester.pumpAndSettle();
  }

  /// «Редактирование» → «Время работы» → «Сохранить» → раздел [section].
  /// Возвращает данные, с которыми раздел открылся.
  Future<PartnerRegistration> openAfterHours(
      WidgetTester tester, String section) async {
    tester.view.physicalSize = const Size(1080, 3600);
    tester.view.devicePixelRatio = 2;
    addTearDown(tester.view.reset);

    final provider = PartnerDashboardProvider();
    addTearDown(provider.dispose);
    await tester.pumpWidget(ChangeNotifierProvider.value(
      value: provider,
      child: const MaterialApp(
        home: EditEstablishmentScreen(establishmentId: _id),
      ),
    ));
    await tester.pumpAndSettle();

    await tapText(tester, 'Время работы');
    await tapText(tester, 'Сохранить');
    expect(puts().single.keys, ['working_hours'],
        reason: 'предпосылка: ушли одни часы');
    expect(find.text('Время работы сохранено'), findsWidgets);
    // Плашка уходит сама; без паузы она закрыла бы нижние пункты меню.
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();

    await tapText(tester, section);
    return tester
        .widget<PartnerRegistrationScreen>(
            find.byType(PartnerRegistrationScreen))
        .initialData!;
  }

  testWidgets(
      '«Медиа» после сохранения часов — прежние фото, меню, PDF и обложка; '
      'сохранение «Медиа» ничего не стирает', (tester) async {
    final opened = await openAfterHours(tester, 'Медиа');

    expect(opened.interiorPhotos, [_cover, _hall]);
    expect(opened.menuPhotos, [_menuA]);
    expect(opened.menuPdfs.map((pdf) => pdf.url), [_menuPdf]);
    expect(opened.primaryPhotoUrl, _cover);

    await tapText(tester, 'Сохранить');
    final body = puts().last;
    expect(body['interior_photos'], [_cover, _hall]);
    expect(body['menu_photos'], [_menuA, _menuPdf]);
    expect(body['interior_photos_seen'], unorderedEquals([_cover, _hall]));
    expect(body['menu_photos_seen'], unorderedEquals([_menuA, _menuPdf]));
    expect(body.containsKey('primary_photo'), isFalse);
  });

  testWidgets('«Ваши данные» после сохранения часов — прежние', (tester) async {
    final opened = await openAfterHours(tester, 'Ваши данные');

    expect(opened.legalName, 'ООО «Мост»');
    expect(opened.unp, '123456789');
    expect(opened.contactPerson, 'Анна');
    expect(opened.contactEmail, 'anna@example.com');
  });

  // Новый сервер отвечает на сохранение списками — они свежее прочитанных.
  testWidgets('ответ на сохранение со списками: «Медиа» открывается с ними',
      (tester) async {
    saveExtras = {
      'primary_photo': {'url': _hall, 'thumbnail_url': _hall},
      'interior_photos': [_hall, _cover],
      'menu_photos': [_menuA, _menuPdf, _fromSite],
    };

    final opened = await openAfterHours(tester, 'Медиа');

    expect(opened.interiorPhotos, [_hall, _cover]);
    expect(opened.menuPhotos, [_menuA, _fromSite]);
    expect(opened.primaryPhotoUrl, _hall);
  });

  test('в списке заведений обложка после сохранения часов остаётся', () async {
    final provider = PartnerDashboardProvider();
    addTearDown(provider.dispose);
    await provider.loadEstablishments();
    expect(provider.establishments.single.primaryImageUrl, _cover,
        reason: 'предпосылка: обложка пришла со списком');

    final saved = await provider.updateEstablishment(
      _id,
      {'working_hours': _row['working_hours']},
      failureMessage: 'Не удалось сохранить',
    );

    expect(saved, isTrue);
    expect(provider.establishments.single.primaryImageUrl, _cover);
  });
}

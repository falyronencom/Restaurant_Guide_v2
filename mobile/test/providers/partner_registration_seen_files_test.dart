import 'package:flutter_test/flutter_test.dart';
import 'package:restaurant_guide_mobile/models/partner_registration.dart';
import 'package:restaurant_guide_mobile/providers/partner_registration_provider.dart';
import 'package:restaurant_guide_mobile/services/partner_service.dart';

import '../support/wire_stand.dart';

/// Правка карточки из кабинета: какие файлы форма называет «виденными» и когда
/// шлёт обложку.
///
/// Сохранение шлёт фото заведения и файлы меню списком «так должно быть», и
/// сервер удалял всё, чего в списке нет, — в том числе файл, добавленный с
/// компьютера, пока на телефоне открыта правка. Теперь рядом со списком идёт
/// второй — `menu_photos_seen` / `interior_photos_seen`: файлы, про которые
/// форма знает, что они лежат на сервере. Сервер удаляет только виденный и
/// убранный, а виденный, которого на сервере уже нет, не возвращает.
///
/// Здесь — договор клиента с сервером: проверяется тело запроса, списки —
/// литералами. Провайдер, сервис и `ApiClient` исполняются целиком, подменён
/// только транспорт.
const _id = '11111111-2222-3333-4444-555555555555';
const _card = '/api/v1/partner/establishments/$_id';

const _cloud = 'https://res.cloudinary.com/demo/image/upload';
const _cover = '$_cloud/v1/establishments/temp/u1/interior/cover';
const _hall = '$_cloud/v1/establishments/temp/u1/interior/hall';
const _menuA = '$_cloud/v1/establishments/temp/u1/menu/a';
const _menuB = '$_cloud/v1/establishments/temp/u1/menu/b';
const _menuPdf = '$_cloud/v1/establishments/temp/u1/menu_pdf/card.pdf';

const _newPhoto = '$_cloud/v2/establishments/temp/u1/interior/new';
const _newMenu = '$_cloud/v2/establishments/temp/u1/menu/new';
const _newPdfUrl = '$_cloud/v2/establishments/temp/u1/menu_pdf/new.pdf';
const _newPdf = MenuPdf(
  url: _newPdfUrl,
  thumbnailUrl: '',
  previewUrl: '',
  fileName: 'Меню лето.pdf',
);

void main() {
  /// Сервер отклоняет сохранение. Код 4xx: транспорт его не повторяет.
  late bool refuse;
  late StubAdapter wire;

  setUp(() {
    refuse = false;
    wire = installWireStand((o) {
      if (o.method == 'PUT' && refuse) {
        return jsonBody({
          'success': false,
          'message': 'Отказ',
          'error': {'code': 'CITY_MISMATCH'},
        }, status: 422);
      }
      return jsonBody({
        'success': true,
        'data': {
          'establishment': {
            'id': _id,
            'name': 'Кофейня у моста',
            'status': 'active',
            'categories': ['Кофейня'],
            'cuisines': ['Европейская'],
            'city': 'Минск',
            'address': 'Немига, 1',
            'primary_photo': {'url': _cover, 'thumbnail_url': _cover},
            'interior_photos': [_cover, _hall],
            'menu_photos': [_menuA, _menuB, _menuPdf],
          },
        },
      });
    });
  });

  /// Партнёр открывает правку раздела «Медиа», как экран кабинета: карточку
  /// берёт с сервера.
  Future<PartnerRegistrationProvider> openMediaEdit() async {
    final card = await PartnerService().getEstablishmentDetails(_id);
    final p = PartnerRegistrationProvider(
      editMode: true,
      establishmentId: _id,
      initialStep: 3,
      initialData: PartnerRegistrationProvider.dataFromEstablishment(card),
    );
    addTearDown(p.dispose);
    return p;
  }

  Map<String, dynamic> lastPut() {
    final request = wire.requests.lastWhere((o) => o.method == 'PUT');
    expect(request.path, _card);
    return request.data as Map<String, dynamic>;
  }

  group('виденные файлы', () {
    test('убрал файл меню, с которым карточка открылась: он среди виденных, а в '
        'списке меню его нет', () async {
      final p = await openMediaEdit();
      p.removeMenuPhoto(_menuB);

      expect(await p.saveChanges(), isTrue);

      expect(lastPut()['menu_photos'], [_menuA, _menuPdf]);
      expect(lastPut()['menu_photos_seen'],
          unorderedEquals([_menuA, _menuB, _menuPdf]));
    });

    test('убрал фото заведения: оно среди виденных, а в списке фото его нет',
        () async {
      final p = await openMediaEdit();
      p.removeInteriorPhoto(_hall);

      expect(await p.saveChanges(), isTrue);

      expect(lastPut()['interior_photos'], [_cover]);
      expect(
          lastPut()['interior_photos_seen'], unorderedEquals([_cover, _hall]));
    });

    test('убрал PDF меню: он среди виденных файлов меню', () async {
      final p = await openMediaEdit();
      p.removeMenuPdf(_menuPdf);

      expect(await p.saveChanges(), isTrue);

      expect(lastPut()['menu_photos'], [_menuA, _menuB]);
      expect(lastPut()['menu_photos_seen'],
          unorderedEquals([_menuA, _menuB, _menuPdf]));
      expect(lastPut().containsKey('menu_pdfs'), isFalse,
          reason: 'поле только создания; правка его не читает');
    });

    test('добавил фото, файл меню и PDF: среди виденных их нет', () async {
      final p = await openMediaEdit();
      p.addInteriorPhoto(_newPhoto);
      p.addMenuPhoto(_newMenu);
      p.addMenuPdf(_newPdf);

      expect(await p.saveChanges(), isTrue);

      final body = lastPut();
      expect(body['interior_photos'], [_cover, _hall, _newPhoto]);
      expect(body['interior_photos_seen'], unorderedEquals([_cover, _hall]));
      expect(body['menu_photos'],
          unorderedEquals([_menuA, _menuB, _newMenu, _menuPdf, _newPdfUrl]));
      expect(body['menu_photos_seen'],
          unorderedEquals([_menuA, _menuB, _menuPdf]));
    });

    test('сохранил другой раздел: виденные уходят вместе со списками',
        () async {
      final p = await openMediaEdit();
      p.updateBasicInfo(name: 'Кофейня у реки');

      expect(await p.saveChanges(), isTrue);

      final body = lastPut();
      expect(body['name'], 'Кофейня у реки');
      expect(body['interior_photos_seen'], unorderedEquals([_cover, _hall]));
      expect(body['menu_photos_seen'],
          unorderedEquals([_menuA, _menuB, _menuPdf]));
    });

    // После «Сохранить» мастер ещё открыт, пока перечитывается карточка: второе
    // нажатие — это сохранение той же формы.
    test('сохранил дважды: файл, ушедший первым сохранением, уже виденный — '
        'иначе убрать его эта форма не смогла бы', () async {
      final p = await openMediaEdit();
      p.addMenuPhoto(_newMenu);
      p.addMenuPdf(_newPdf);
      p.addInteriorPhoto(_newPhoto);
      expect(await p.saveChanges(), isTrue);

      p.removeMenuPhoto(_newMenu);
      p.removeMenuPdf(_newPdfUrl);
      p.removeInteriorPhoto(_newPhoto);
      expect(await p.saveChanges(), isTrue);

      final body = lastPut();
      expect(body['menu_photos'], [_menuA, _menuB, _menuPdf]);
      expect(body['menu_photos_seen'],
          unorderedEquals([_menuA, _menuB, _newMenu, _menuPdf, _newPdfUrl]));
      expect(body['interior_photos'], [_cover, _hall]);
      expect(body['interior_photos_seen'],
          unorderedEquals([_cover, _hall, _newPhoto]));
    });

    test('сохранение отклонено: добавленный файл виденным не стал, убранный — '
        'остался', () async {
      final p = await openMediaEdit();
      p.addMenuPhoto(_newMenu);
      p.removeMenuPhoto(_menuA);
      refuse = true;
      expect(await p.saveChanges(), isFalse);

      refuse = false;
      expect(await p.saveChanges(), isTrue);

      expect(lastPut()['menu_photos'], [_menuB, _newMenu, _menuPdf]);
      expect(lastPut()['menu_photos_seen'],
          unorderedEquals([_menuA, _menuB, _menuPdf]));
    });

    test('файл убрали, пока сохранение в пути: он остаётся виденным', () async {
      final p = await openMediaEdit();
      final saving = p.saveChanges();
      p.removeMenuPhoto(_menuA);
      expect(await saving, isTrue);
      expect(lastPut()['menu_photos'], [_menuA, _menuB, _menuPdf],
          reason: 'предпосылка: первое сохранение ушло с этим файлом');

      expect(await p.saveChanges(), isTrue);

      expect(lastPut()['menu_photos'], [_menuB, _menuPdf]);
      expect(lastPut()['menu_photos_seen'],
          unorderedEquals([_menuA, _menuB, _menuPdf]));
    });

    test('форма не знает, что на сервере: виденные — пустой список, а не '
        'пропуск поля', () async {
      final p = PartnerRegistrationProvider(
        editMode: true,
        establishmentId: _id,
        initialStep: 3,
      );
      addTearDown(p.dispose);
      p.addInteriorPhoto(_newPhoto);
      p.addMenuPhoto(_newMenu);

      expect(await p.saveChanges(), isTrue);

      expect(lastPut()['interior_photos_seen'], <String>[]);
      expect(lastPut()['menu_photos_seen'], <String>[]);
    });

    test('списка в сохранении нет — нет и виденных', () async {
      final p = PartnerRegistrationProvider(
        editMode: true,
        establishmentId: _id,
        initialStep: 4,
        initialData: const PartnerRegistration(name: 'Кофейня у моста'),
      );
      addTearDown(p.dispose);

      expect(await p.saveChanges(), isTrue);

      for (final field in [
        'interior_photos',
        'interior_photos_seen',
        'menu_photos',
        'menu_photos_seen',
      ]) {
        expect(lastPut().containsKey(field), isFalse, reason: field);
      }
    });
  });

  group('обложка уходит, только если её сменили', () {
    test('не трогал — не уходит, даже когда менял фото и меню', () async {
      final p = await openMediaEdit();
      p.addInteriorPhoto(_newPhoto);
      p.removeInteriorPhoto(_hall);
      p.removeMenuPhoto(_menuB);

      expect(await p.saveChanges(), isTrue);

      expect(lastPut().containsKey('primary_photo'), isFalse);
    });

    test('сменил — уходит новая', () async {
      final p = await openMediaEdit();
      p.setPrimaryPhoto(_hall);

      expect(await p.saveChanges(), isTrue);

      expect(lastPut()['primary_photo'], _hall);
    });

    test('сменил и вернул прежнюю — не уходит', () async {
      final p = await openMediaEdit();
      p.setPrimaryPhoto(_hall);
      p.setPrimaryPhoto(_cover);

      expect(await p.saveChanges(), isTrue);

      expect(lastPut().containsKey('primary_photo'), isFalse);
    });

    test('убрал фото-обложку — уходит та, что форма показала вместо неё',
        () async {
      final p = await openMediaEdit();
      p.removeInteriorPhoto(_cover);

      expect(await p.saveChanges(), isTrue);

      expect(lastPut()['primary_photo'], _hall);
    });

    test('сохранение отклонено — сменённая уходит и при повторе; дошла — больше '
        'не уходит', () async {
      final p = await openMediaEdit();
      p.setPrimaryPhoto(_hall);
      refuse = true;
      expect(await p.saveChanges(), isFalse);

      refuse = false;
      expect(await p.saveChanges(), isTrue);
      expect(lastPut()['primary_photo'], _hall);

      expect(await p.saveChanges(), isTrue);
      expect(lastPut().containsKey('primary_photo'), isFalse);
    });
  });
}

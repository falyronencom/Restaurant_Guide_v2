/// Partner Registration data model
/// Contains all data collected during the 6-step registration wizard
/// Phase 5.1 - Partner Registration Flow
library partner_registration;

import 'package:restaurant_guide_mobile/models/establishment.dart';
import 'package:restaurant_guide_mobile/utils/open_status.dart';

/// Working hours for a single period (weekdays or weekends)
class WorkingHoursPeriod {
  final String open;
  final String close;

  const WorkingHoursPeriod({
    required this.open,
    required this.close,
  });

  Map<String, dynamic> toJson() => {
        'open': open,
        'close': close,
      };

  factory WorkingHoursPeriod.fromJson(Map<String, dynamic> json) {
    return WorkingHoursPeriod(
      open: json['open'] as String,
      close: json['close'] as String,
    );
  }

  WorkingHoursPeriod copyWith({
    String? open,
    String? close,
  }) {
    return WorkingHoursPeriod(
      open: open ?? this.open,
      close: close ?? this.close,
    );
  }
}

/// Working hours container for weekdays and weekends (legacy)
class WorkingHours {
  final WorkingHoursPeriod? weekdays;
  final WorkingHoursPeriod? weekends;

  const WorkingHours({
    this.weekdays,
    this.weekends,
  });

  Map<String, dynamic> toJson() => {
        if (weekdays != null) 'weekdays': weekdays!.toJson(),
        if (weekends != null) 'weekends': weekends!.toJson(),
      };

  factory WorkingHours.fromJson(Map<String, dynamic> json) {
    return WorkingHours(
      weekdays: json['weekdays'] != null
          ? WorkingHoursPeriod.fromJson(json['weekdays'])
          : null,
      weekends: json['weekends'] != null
          ? WorkingHoursPeriod.fromJson(json['weekends'])
          : null,
    );
  }

  WorkingHours copyWith({
    WorkingHoursPeriod? weekdays,
    WorkingHoursPeriod? weekends,
  }) {
    return WorkingHours(
      weekdays: weekdays ?? this.weekdays,
      weekends: weekends ?? this.weekends,
    );
  }
}

/// Working hours for a single day
class DayWorkingHours {
  final bool isOpen;
  final String? openTime;
  final String? closeTime;

  const DayWorkingHours({
    this.isOpen = false,
    this.openTime,
    this.closeTime,
  });

  /// Выходной заполнен всегда; рабочий день — только с обоими правильными
  /// временами. Такой день сервер не принимает при отправке на модерацию и при
  /// правке опубликованной карточки.
  bool get isComplete =>
      !isOpen ||
      (clockMinutes(openTime) != null && clockMinutes(closeTime) != null);

  Map<String, dynamic> toJson() => {
        'is_open': isOpen,
        if (openTime != null) 'open': openTime,
        if (closeTime != null) 'close': closeTime,
      };

  /// Запись дня с сервера в любом виде: объект, строка импорта «10:00-22:00» или
  /// мусор. Выходной остаётся выходным. Всё остальное, что не читается как часы,
  /// — записи на день нет, время пустое (сайт присылал `open: ''`), мусор, — рабочий
  /// день без времени: партнёр увидит, что день не заполнен, и решит сам. Прочитанный
  /// как выходной, день без записи при первом сохранении мастера стал бы им
  /// на сервере, и гость читал бы «Закрыто» про день, который никто не закрывал.
  factory DayWorkingHours.fromJson(Object? json) {
    if (json is Map && json['is_open'] == false) {
      // Время выходного дня хранится: включив день снова, партнёр его увидит.
      final open = clockMinutes(json['open']);
      final close = clockMinutes(json['close']);
      return DayWorkingHours(
        openTime: open == null ? null : clockLabel(open),
        closeTime: close == null ? null : clockLabel(close),
      );
    }
    final parsed = Establishment.parseDayHours(json);
    return DayWorkingHours(
      isOpen: true,
      openTime: parsed?['open'] as String?,
      closeTime: parsed?['close'] as String?,
    );
  }

  DayWorkingHours copyWith({
    bool? isOpen,
    String? openTime,
    String? closeTime,
  }) {
    return DayWorkingHours(
      isOpen: isOpen ?? this.isOpen,
      openTime: openTime ?? this.openTime,
      closeTime: closeTime ?? this.closeTime,
    );
  }
}

/// Weekly working hours with all 7 days
class WeeklyWorkingHours {
  final DayWorkingHours monday;
  final DayWorkingHours tuesday;
  final DayWorkingHours wednesday;
  final DayWorkingHours thursday;
  final DayWorkingHours friday;
  final DayWorkingHours saturday;
  final DayWorkingHours sunday;

  const WeeklyWorkingHours({
    this.monday = const DayWorkingHours(),
    this.tuesday = const DayWorkingHours(),
    this.wednesday = const DayWorkingHours(),
    this.thursday = const DayWorkingHours(),
    this.friday = const DayWorkingHours(),
    this.saturday = const DayWorkingHours(),
    this.sunday = const DayWorkingHours(),
  });

  /// Get working hours by day index (0 = Monday, 6 = Sunday)
  DayWorkingHours getDay(int index) {
    switch (index) {
      case 0:
        return monday;
      case 1:
        return tuesday;
      case 2:
        return wednesday;
      case 3:
        return thursday;
      case 4:
        return friday;
      case 5:
        return saturday;
      case 6:
        return sunday;
      default:
        return monday;
    }
  }

  /// Create copy with updated day
  WeeklyWorkingHours updateDay(int index, DayWorkingHours hours) {
    return WeeklyWorkingHours(
      monday: index == 0 ? hours : monday,
      tuesday: index == 1 ? hours : tuesday,
      wednesday: index == 2 ? hours : wednesday,
      thursday: index == 3 ? hours : thursday,
      friday: index == 4 ? hours : friday,
      saturday: index == 5 ? hours : saturday,
      sunday: index == 6 ? hours : sunday,
    );
  }

  /// Check if any day is configured
  bool get hasAnyHours =>
      monday.isOpen ||
      tuesday.isOpen ||
      wednesday.isOpen ||
      thursday.isOpen ||
      friday.isOpen ||
      saturday.isOpen ||
      sunday.isOpen;

  /// Номера дней (0 — понедельник), отмеченных рабочими без правильного времени.
  List<int> get incompleteDays => [
        for (var i = 0; i < DayNames.days.length; i++)
          if (!getDay(i).isComplete) i,
      ];

  /// Есть хотя бы один рабочий день с обоими временами.
  bool get hasWorkingDay => [
        for (var i = 0; i < DayNames.days.length; i++) getDay(i),
      ].any((day) => day.isOpen && day.isComplete);

  Map<String, dynamic> toJson() => {
        'monday': monday.toJson(),
        'tuesday': tuesday.toJson(),
        'wednesday': wednesday.toJson(),
        'thursday': thursday.toJson(),
        'friday': friday.toJson(),
        'saturday': saturday.toJson(),
        'sunday': sunday.toJson(),
      };

  factory WeeklyWorkingHours.fromJson(Map<String, dynamic> json) {
    return WeeklyWorkingHours(
      monday: DayWorkingHours.fromJson(json['monday']),
      tuesday: DayWorkingHours.fromJson(json['tuesday']),
      wednesday: DayWorkingHours.fromJson(json['wednesday']),
      thursday: DayWorkingHours.fromJson(json['thursday']),
      friday: DayWorkingHours.fromJson(json['friday']),
      saturday: DayWorkingHours.fromJson(json['saturday']),
      sunday: DayWorkingHours.fromJson(json['sunday']),
    );
  }
}

/// Day names in Russian
class DayNames {
  static const List<String> days = [
    'Понедельник',
    'Вторник',
    'Среда',
    'Четверг',
    'Пятница',
    'Суббота',
    'Воскресенье',
  ];

  /// В винительном падеже — для «укажите время на понедельник».
  static const List<String> daysAccusative = [
    'понедельник',
    'вторник',
    'среду',
    'четверг',
    'пятницу',
    'субботу',
    'воскресенье',
  ];
}

/// Что не так с часами, в которых дни [dayIndexes] отмечены рабочими без
/// времени. Слова утверждены Координатором 06.11.2026 («Да на 1–6») — те же, что
/// у отказа сервера (`workingHoursIncomplete` в `establishmentRefusals.js`).
String incompleteHoursMessage(List<int> dayIndexes) {
  final names = dayIndexes.map((i) => DayNames.daysAccusative[i]).join(', ');
  final choice = dayIndexes.length == 1
      ? 'отметьте этот день выходным'
      : 'отметьте эти дни выходными';
  return 'Часы работы заполнены не до конца. Укажите время открытия и закрытия '
      'на $names или $choice.';
}

/// Address information for establishment
class EstablishmentAddress {
  final String city;
  final String street;
  final String building;

  const EstablishmentAddress({
    required this.city,
    required this.street,
    required this.building,
  });

  Map<String, dynamic> toJson() => {
        'city': city,
        'street': street,
        'building': building,
      };

  factory EstablishmentAddress.fromJson(Map<String, dynamic> json) {
    return EstablishmentAddress(
      city: json['city'] as String,
      street: json['street'] as String,
      building: json['building'] as String,
    );
  }
}

/// PDF menu file uploaded during registration
///
/// Stores Cloudinary URLs (original + first-page transformations) plus the
/// original filename. Filename doubles as the tile label and is persisted
/// to establishment_media.caption on final submission.
class MenuPdf {
  final String url;
  final String thumbnailUrl;
  final String previewUrl;
  final String fileName;

  const MenuPdf({
    required this.url,
    required this.thumbnailUrl,
    required this.previewUrl,
    required this.fileName,
  });

  Map<String, dynamic> toJson() => {
        'url': url,
        'thumbnail_url': thumbnailUrl,
        'preview_url': previewUrl,
        'file_name': fileName,
      };

  factory MenuPdf.fromJson(Map<String, dynamic> json) => MenuPdf(
        url: json['url'] as String,
        thumbnailUrl: json['thumbnail_url'] as String,
        previewUrl: json['preview_url'] as String,
        fileName: json['file_name'] as String? ?? 'menu.pdf',
      );

  /// Ссылка карточки ведёт на PDF. Карточка партнёра отдаёт меню одним
  /// списком ссылок (`menu_photos`): фото и PDF лежат на сервере в одной
  /// корзине «меню». Ссылка облака на PDF кончается на `.pdf`, ссылка на фото
  /// расширения не несёт — по нему сервер и сам отличает PDF
  /// (`isPdfLink` в `establishmentService.js`).
  static bool isPdfLink(String url) =>
      url.split('?').first.toLowerCase().endsWith('.pdf');

  /// PDF, который уже приложен к карточке: правка знает о нём только ссылку.
  /// Имени файла сервер в карточке партнёра не отдаёт — плитка подписана
  /// [label]. Первую страницу рисует облако по ссылке — той же
  /// трансформацией, что и сервер при загрузке (`generatePdfThumbnailUrl`,
  /// `generatePdfPreviewUrl`).
  factory MenuPdf.fromCardLink(String url, {required String label}) => MenuPdf(
        url: url,
        thumbnailUrl: _firstPage(url, 'c_fill,h_300,pg_1,w_400'),
        previewUrl: _firstPage(url, 'c_limit,pg_1,w_1200'),
        fileName: label,
      );

  /// Первая страница PDF картинкой JPG. Ссылка не из облака — пустая строка:
  /// плитка покажет значок PDF, а не будет качать файл целиком.
  static String _firstPage(String url, String size) {
    const upload = '/image/upload/';
    final path = url.split('?').first;
    final at = path.indexOf(upload);
    if (at < 0 || !isPdfLink(path)) return '';
    final head = path.substring(0, at + upload.length);
    final tail =
        path.substring(at + upload.length, path.length - '.pdf'.length);
    return '$head$size/f_jpg,q_auto/$tail.jpg';
  }
}

/// Partner Registration data model
/// Collects data across 6 wizard steps
class PartnerRegistration {
  // Step 1: Categories (max 2)
  final List<String> categories;

  // Step 2: Cuisine types (max 3; none needed for a cuisine-optional category)
  final List<String> cuisineTypes;

  /// Нужна ли кухня при выбранных категориях (см. [CategoryOptions.isCuisineRequired]).
  bool get cuisineRequired => CategoryOptions.isCuisineRequired(categories);

  // Step 3: Basic Information
  final String? name;
  final String? description;
  final String? phone;
  final String? email;
  final String? instagram;
  final WorkingHours? workingHours;
  final WeeklyWorkingHours? weeklyWorkingHours;
  final String? priceRange;
  final List<String> attributes;

  // Step 4: Media
  final List<String> interiorPhotos;
  final List<String> menuPhotos;
  final List<MenuPdf> menuPdfs;
  final String? primaryPhotoUrl;

  // Step 5: Address
  final String? city;
  final String? street;
  final String? building;
  final double? latitude;
  final double? longitude;

  // Step 6: Legal Information
  final String? legalName;
  final String? unp;
  final String? contactPerson;
  final String? contactEmail;
  final String? registrationDocumentUrl;

  const PartnerRegistration({
    this.categories = const [],
    this.cuisineTypes = const [],
    this.name,
    this.description,
    this.phone,
    this.email,
    this.instagram,
    this.workingHours,
    this.weeklyWorkingHours,
    this.priceRange,
    this.attributes = const [],
    this.interiorPhotos = const [],
    this.menuPhotos = const [],
    this.menuPdfs = const [],
    this.primaryPhotoUrl,
    this.city,
    this.street,
    this.building,
    this.latitude,
    this.longitude,
    this.legalName,
    this.unp,
    this.contactPerson,
    this.contactEmail,
    this.registrationDocumentUrl,
  });

  /// Convert to JSON for API submission
  /// Maps Flutter field names to backend expected format
  Map<String, dynamic> toJson() {
    // Build address string from components
    final addressParts = <String>[];
    if (street != null && street!.isNotEmpty) addressParts.add(street!);
    if (building != null && building!.isNotEmpty) addressParts.add(building!);
    final addressString = addressParts.join(', ');

    // Convert attributes array to object format
    final attributesObject = <String, bool>{};
    for (final attr in attributes) {
      attributesObject[attr] = true;
    }

    // Часов нет — поля нет. Прежде здесь подставлялись Пн–Пт 09:00–21:00 и
    // Сб–Вс 10:00–22:00: гость видел часы, которых партнёр не указывал, а правка
    // карточки без часов их записывала (решение Координатора 06.11.2026, п. 6).
    // Шаг «О заведении» теперь без рабочего дня не пропускает.
    //
    // Часы с незаполненным днём — тоже без поля. Правка адреса или фото шлёт всю
    // карточку, и сервер отказал бы ей целиком: день чинится на экране часов, а
    // хранимые часы до тех пор не трогаем. Как на сайте (`toUpdatePayload`).
    final weekly = weeklyWorkingHours;
    final workingHoursJson = weekly != null && weekly.incompleteDays.isNotEmpty
        ? null
        : weekly?.toJson() ?? workingHours?.toJson();

    return {
      'name': name,
      if (description != null) 'description': description,
      // Backend expects 'categories' with Russian names
      'categories': categories.map((id) => _categoryIdToName(id)).toList(),
      // Backend expects 'cuisines' with Russian names
      'cuisines': cuisineTypes.map((id) => _cuisineIdToName(id)).toList(),
      // City at root level (not inside address object)
      'city': city ?? 'Минск',
      // Address as string
      'address': addressString.isNotEmpty ? addressString : 'Не указан',
      // Coordinates
      'latitude': latitude ?? CityOptions.coordinatesFor(city ?? 'Минск').$1,
      'longitude': longitude ?? CityOptions.coordinatesFor(city ?? 'Минск').$2,
      if (workingHoursJson != null) 'working_hours': workingHoursJson,
      // Optional fields
      if (phone != null && phone!.isNotEmpty)
        'phone': phone!.replaceAll(' ', ''),
      if (email != null && email!.isNotEmpty) 'email': email,
      if (instagram != null && instagram!.isNotEmpty) 'website': instagram,
      if (priceRange != null) 'price_range': priceRange,
      // Attributes as object (not array)
      if (attributesObject.isNotEmpty) 'attributes': attributesObject,
      // Legal info (optional for backend)
      if (legalName != null) 'legal_name': legalName,
      if (unp != null) 'unp': unp,
      if (contactPerson != null) 'contact_person': contactPerson,
      if (contactEmail != null) 'contact_email': contactEmail,
      // Photos - send separately by type for proper categorization in establishment_media
      if (interiorPhotos.isNotEmpty) 'interior_photos': interiorPhotos,
      if (menuPhotos.isNotEmpty) 'menu_photos': menuPhotos,
      if (menuPdfs.isNotEmpty)
        'menu_pdfs': menuPdfs.map((pdf) => pdf.toJson()).toList(),
      if (primaryPhotoUrl != null) 'primary_photo': primaryPhotoUrl,
    };
  }

  /// Файлы меню — фото и PDF вместе: на сервере это одна корзина
  /// `menu_photos`.
  List<String> get menuFiles => [
        ...menuPhotos,
        ...menuPdfs.map((pdf) => pdf.url),
      ];

  /// Тело правки карточки (PUT). [saved] — какой карточка лежит на сервере,
  /// насколько форма знает: последнее чтение или последнее своё удачное
  /// сохранение; `null` — форма не знает ничего.
  ///
  /// **PDF меню** едут вместе с фото меню, в `menu_photos`. `menu_pdfs` — поле
  /// только создания, правка его не читает: до 18.10.2026 PDF, добавленный при
  /// правке, уходил этим полем, загружался в облако, а к карточке не
  /// прикладывался.
  ///
  /// **Виденные файлы** (`…_seen`) идут рядом с каждым списком: файлы, про
  /// которые форма знает, что они лежат на сервере. Сервер удаляет только
  /// виденный файл, которого нет в списке, — партнёр убрал его в этой форме.
  /// Файл, добавленный тем временем с компьютера, форма не видела, и он
  /// остаётся. Пустой список не пропускается: без поля сервер удаляет всё,
  /// чего нет в списке.
  ///
  /// **Обложка** — только сменённая в этой форме: иначе правка адреса
  /// возвращала бы обложку, которую тем временем сменили с компьютера.
  Map<String, dynamic> toUpdateJson({required PartnerRegistration? saved}) {
    final json = copyWith(menuPhotos: menuFiles, menuPdfs: const []).toJson();
    if (json.containsKey('interior_photos')) {
      json['interior_photos_seen'] = saved?.interiorPhotos ?? const <String>[];
    }
    if (json.containsKey('menu_photos')) {
      json['menu_photos_seen'] = saved?.menuFiles ?? const <String>[];
    }
    if (primaryPhotoUrl == saved?.primaryPhotoUrl) json.remove('primary_photo');
    return json;
  }

  /// Convert category ID to Russian name for backend
  static String _categoryIdToName(String id) {
    const mapping = {
      'restaurant': 'Ресторан',
      'coffee': 'Кофейня',
      'cafe_dining': 'Кафе',
      'fastfood': 'Фаст-фуд',
      'bar': 'Бар',
      'confectionery': 'Кондитерская',
      'pizzeria': 'Пиццерия',
      'bakery': 'Пекарня',
      'pub': 'Паб',
      'canteen': 'Столовая',
      'hookah': 'Кальянная',
      'bowling': 'Боулинг',
      'karaoke': 'Караоке',
      'billiards': 'Бильярд',
      'nightclub': 'Клуб',
    };
    return mapping[id] ?? id;
  }

  /// Convert Russian category name back to ID
  static String categoryNameToId(String name) {
    const mapping = {
      'Ресторан': 'restaurant',
      'Кофейня': 'coffee',
      'Кафейня': 'coffee',
      'Кафе': 'cafe_dining',
      'Фаст-фуд': 'fastfood',
      'Бар': 'bar',
      'Кондитерская': 'confectionery',
      'Пиццерия': 'pizzeria',
      'Пекарня': 'bakery',
      'Паб': 'pub',
      'Столовая': 'canteen',
      'Кальян': 'hookah',
      'Кальянная': 'hookah',
      'Боулинг': 'bowling',
      'Караоке': 'karaoke',
      'Бильярд': 'billiards',
      // С 16.03 «Клуб» был только в прямом сопоставлении: при правке
      // карточки клуба плитка не отмечалась, снять её было нельзя, а кухня
      // становилась обязательной (сверка 25.10.2026, W5c).
      'Клуб': 'nightclub',
    };
    return mapping[name] ?? name;
  }

  /// Convert cuisine ID to Russian name for backend
  static String _cuisineIdToName(String id) {
    const mapping = {
      'national': 'Народная',
      'author': 'Авторская',
      'asian': 'Азиатская',
      'american': 'Американская',
      'italian': 'Итальянская',
      'japanese': 'Японская',
      'georgian': 'Грузинская',
      'vegetarian': 'Вегетарианская',
      'mixed': 'Смешанная',
      'european': 'Европейская',
      'chinese': 'Китайская',
      'eastern': 'Восточная',
    };
    return mapping[id] ?? id;
  }

  /// Convert Russian cuisine name back to ID
  static String cuisineNameToId(String name) {
    const mapping = {
      'Народная': 'national',
      'Авторская': 'author',
      'Азиатская': 'asian',
      'Американская': 'american',
      'Итальянская': 'italian',
      'Японская': 'japanese',
      'Грузинская': 'georgian',
      'Вегетарианская': 'vegetarian',
      'Смешанная': 'mixed',
      'Европейская': 'european',
      'Китайская': 'chinese',
      'Восточная': 'eastern',
    };
    return mapping[name] ?? name;
  }

  /// Create a copy with updated fields
  PartnerRegistration copyWith({
    List<String>? categories,
    List<String>? cuisineTypes,
    String? name,
    String? description,
    String? phone,
    String? email,
    String? instagram,
    WorkingHours? workingHours,
    WeeklyWorkingHours? weeklyWorkingHours,
    String? priceRange,
    List<String>? attributes,
    List<String>? interiorPhotos,
    List<String>? menuPhotos,
    List<MenuPdf>? menuPdfs,
    String? primaryPhotoUrl,
    String? city,
    String? street,
    String? building,
    double? latitude,
    double? longitude,
    String? legalName,
    String? unp,
    String? contactPerson,
    String? contactEmail,
    String? registrationDocumentUrl,
  }) {
    return PartnerRegistration(
      categories: categories ?? this.categories,
      cuisineTypes: cuisineTypes ?? this.cuisineTypes,
      name: name ?? this.name,
      description: description ?? this.description,
      phone: phone ?? this.phone,
      email: email ?? this.email,
      instagram: instagram ?? this.instagram,
      workingHours: workingHours ?? this.workingHours,
      weeklyWorkingHours: weeklyWorkingHours ?? this.weeklyWorkingHours,
      priceRange: priceRange ?? this.priceRange,
      attributes: attributes ?? this.attributes,
      interiorPhotos: interiorPhotos ?? this.interiorPhotos,
      menuPhotos: menuPhotos ?? this.menuPhotos,
      menuPdfs: menuPdfs ?? this.menuPdfs,
      primaryPhotoUrl: primaryPhotoUrl ?? this.primaryPhotoUrl,
      city: city ?? this.city,
      street: street ?? this.street,
      building: building ?? this.building,
      latitude: latitude ?? this.latitude,
      longitude: longitude ?? this.longitude,
      legalName: legalName ?? this.legalName,
      unp: unp ?? this.unp,
      contactPerson: contactPerson ?? this.contactPerson,
      contactEmail: contactEmail ?? this.contactEmail,
      registrationDocumentUrl:
          registrationDocumentUrl ?? this.registrationDocumentUrl,
    );
  }
}

/// Category options for Step 1
/// Based on Figma design
class CategoryOptions {
  static const List<CategoryItem> items = [
    CategoryItem(id: 'restaurant', name: 'Ресторан', icon: 'restaurant'),
    CategoryItem(id: 'coffee', name: 'Кофейня', icon: 'coffee'),
    CategoryItem(id: 'cafe_dining', name: 'Кафе', icon: 'cafe'),
    CategoryItem(id: 'fastfood', name: 'Фаст-фуд', icon: 'fastfood'),
    CategoryItem(id: 'bar', name: 'Бар', icon: 'bar'),
    CategoryItem(id: 'confectionery', name: 'Кондитерская', icon: 'cake'),
    CategoryItem(id: 'pizzeria', name: 'Пиццерия', icon: 'pizza'),
    CategoryItem(id: 'bakery', name: 'Пекарня', icon: 'bakery'),
    CategoryItem(id: 'pub', name: 'Паб', icon: 'pub'),
    CategoryItem(id: 'canteen', name: 'Столовая', icon: 'canteen'),
    CategoryItem(id: 'hookah', name: 'Кальянная', icon: 'hookah'),
    CategoryItem(id: 'bowling', name: 'Боулинг', icon: 'bowling'),
    CategoryItem(id: 'karaoke', name: 'Караоке', icon: 'karaoke'),
    CategoryItem(id: 'billiards', name: 'Бильярд', icon: 'billiards'),
    CategoryItem(id: 'nightclub', name: 'Клуб', icon: 'nightclub'),
  ];

  static const int maxSelection = 2;

  /// Категории, которым кухню можно не выбирать: бар и клуб (решение
  /// Координатора В5, 17.10.2026), с 19.10.2026 (Ш17) ещё кальянная, боулинг,
  /// караоке и бильярд; паб — с кухней. Зеркало `CUISINE_OPTIONAL_CATEGORIES`
  /// сервера (`backend/src/constants/establishmentVocab.js`).
  static const Set<String> cuisineOptionalIds = {
    'bar',
    'nightclub',
    'hookah',
    'bowling',
    'karaoke',
    'billiards',
  };

  /// Нужна ли карточке хотя бы одна кухня. Не нужна, только если ВСЕ
  /// выбранные категории — из этого набора: бар, который ещё и ресторан, живёт по
  /// правилу ресторана. Ничего не выбрано — нужна (строже). Сервер отказывает
  /// в том же, что здесь не пропускается.
  static bool isCuisineRequired(List<String> categoryIds) =>
      categoryIds.isEmpty || !categoryIds.every(cuisineOptionalIds.contains);
}

/// Category item model
class CategoryItem {
  final String id;
  final String name;
  final String icon;

  const CategoryItem({
    required this.id,
    required this.name,
    required this.icon,
  });
}

/// Cuisine type options for Step 2
/// Based on Figma design
class CuisineOptions {
  static const List<CuisineItem> items = [
    CuisineItem(id: 'national', name: 'Народная', icon: 'national'),
    CuisineItem(id: 'author', name: 'Авторская', icon: 'author'),
    CuisineItem(id: 'asian', name: 'Азиатская', icon: 'asian'),
    CuisineItem(id: 'american', name: 'Американская', icon: 'american'),
    CuisineItem(id: 'italian', name: 'Итальянская', icon: 'italian'),
    CuisineItem(id: 'japanese', name: 'Японская', icon: 'japanese'),
    CuisineItem(id: 'georgian', name: 'Грузинская', icon: 'georgian'),
    CuisineItem(id: 'vegetarian', name: 'Вегетарианская', icon: 'vegetarian'),
    CuisineItem(id: 'mixed', name: 'Смешанная', icon: 'mixed'),
    CuisineItem(id: 'european', name: 'Европейская', icon: 'continental'),
    CuisineItem(id: 'chinese', name: 'Китайская', icon: 'chinese'),
    CuisineItem(id: 'eastern', name: 'Восточная', icon: 'eastern'),
  ];

  static const int maxSelection = 3;
}

/// Cuisine item model
class CuisineItem {
  final String id;
  final String name;
  final String icon;

  const CuisineItem({
    required this.id,
    required this.name,
    required this.icon,
  });
}

/// Establishment attributes for Step 3
class AttributeOptions {
  static const List<AttributeItem> items = [
    AttributeItem(id: 'delivery', name: 'Доставка еды'),
    AttributeItem(id: 'wifi', name: 'Wi-Fi'),
    AttributeItem(id: 'banquets', name: 'Банкеты'),
    AttributeItem(id: 'terrace', name: 'Летняя терраса'),
    AttributeItem(id: 'smoking', name: 'Залы для курящих'),
    AttributeItem(id: 'kids', name: 'Детская зона'),
    AttributeItem(id: 'pets', name: 'С животными'),
    AttributeItem(id: 'parking', name: 'Парковка'),
  ];
}

/// Attribute item model
class AttributeItem {
  final String id;
  final String name;

  const AttributeItem({
    required this.id,
    required this.name,
  });
}

/// Belarus cities for Step 5
/// Names must match backend validation exactly
class CityOptions {
  static const List<String> cities = [
    'Минск',
    'Гомель',
    'Могилев', // Backend uses 'Могилев' without ё
    'Витебск',
    'Гродно',
    'Брест',
    'Бобруйск',
  ];

  /// City center coordinates derived from backend CITY_BOUNDS
  /// Used as default coordinates when partner selects a city
  static const Map<String, (double lat, double lon)> _cityCoordinates = {
    'Минск': (53.9250, 27.5750),
    'Гродно': (53.6650, 23.8500),
    'Брест': (52.0900, 23.7000),
    'Гомель': (52.4200, 31.0000),
    'Витебск': (55.1900, 30.2000),
    'Могилев': (53.9100, 30.3500),
    'Могилёв': (53.9100, 30.3500), // ё variant — city picker uses 'Могилёв'
    'Бобруйск': (53.1500, 29.2500),
  };

  /// Get center coordinates for a city
  /// Returns (latitude, longitude) tuple
  static (double, double) coordinatesFor(String city) {
    return _cityCoordinates[city] ??
        (53.9250, 27.5750); // Минск as ultimate fallback
  }
}

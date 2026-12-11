import 'package:flutter/foundation.dart';
import 'package:restaurant_guide_mobile/models/partner_establishment.dart';
import 'package:restaurant_guide_mobile/models/partner_analytics.dart';
import 'package:restaurant_guide_mobile/services/account_scope.dart';
import 'package:restaurant_guide_mobile/services/partner_service.dart';
import 'package:restaurant_guide_mobile/utils/error_helpers.dart';

/// Partner Dashboard state provider
/// Manages partner's establishments list and operations
/// Phase 5.2 - Partner Dashboard
class PartnerDashboardProvider with ChangeNotifier {
  final PartnerService _partnerService = PartnerService();

  PartnerDashboardProvider() {
    AccountScope.register(resetAccountScope);
  }

  /// Bumped on every account-scope reset; in-flight requests captured an
  /// older value and drop their writes, so a fetch started under the previous
  /// account can never repopulate state (or mark it initialized) after reset.
  int _generation = 0;

  /// Clears everything cached for the signed-in partner; registered in
  /// [AccountScope], runs on logout / account switch.
  void resetAccountScope() {
    _generation++;
    _establishments = [];
    _isLoading = false;
    _isInitialized = false;
    _error = null;
    _actionError = null;
    _selectedEstablishment = null;
    _isLoadingDetails = false;
    _detailsError = null;
    _analyticsPeriod = '7d';
    _analyticsOverview = null;
    _analyticsTrends = null;
    _isLoadingAnalytics = false;
    _analyticsError = null;
    notifyListeners();
  }

  // ============================================================================
  // State
  // ============================================================================

  List<PartnerEstablishment> _establishments = [];
  bool _isLoading = false;
  bool _isInitialized = false;
  String? _error;
  String? _actionError;

  // Selected establishment for detail view
  PartnerEstablishment? _selectedEstablishment;
  bool _isLoadingDetails = false;
  String? _detailsError;

  // Analytics state
  String _analyticsPeriod = '7d';
  EstablishmentOverview? _analyticsOverview;
  AnalyticsTrends? _analyticsTrends;
  bool _isLoadingAnalytics = false;
  String? _analyticsError;

  // ============================================================================
  // Getters
  // ============================================================================

  /// List of partner's establishments
  List<PartnerEstablishment> get establishments => _establishments;

  /// Whether data is currently loading
  bool get isLoading => _isLoading;

  /// Whether initial load has completed
  bool get isInitialized => _isInitialized;

  /// Error from loading the establishments list
  String? get error => _error;

  /// Текст отказа последнего действия экрана заведения: часы работы,
  /// повторная отправка на модерацию, приостановка, возобновление, удаление.
  /// Его показывает красная плашка — фраза сервера или транспорта целиком,
  /// без приставки, а без готовой фразы — общая фраза действия (решение
  /// Координатора 13.10.2026, то же правило, что у правки в мастере).
  ///
  /// Отдельно от [error]: по [error] профиль решает, показать список
  /// заведений или «Не удалось загрузить данные…». До 13.10.2026 отказ
  /// действия писался туда же и прятал список, пока партнёр не нажмёт
  /// «Повторить» или не переключит вкладку.
  String? get actionError => _actionError;

  /// Whether partner has any establishments
  bool get hasEstablishments => _establishments.isNotEmpty;

  /// Count of establishments
  int get establishmentCount => _establishments.length;

  /// Selected establishment for detail view
  PartnerEstablishment? get selectedEstablishment => _selectedEstablishment;

  /// Whether details are loading
  bool get isLoadingDetails => _isLoadingDetails;

  /// Error from loading establishment details (separate from list error)
  String? get detailsError => _detailsError;

  /// Current analytics period code (7d, 30d, 90d)
  String get analyticsPeriod => _analyticsPeriod;

  /// Analytics overview for the selected establishment
  EstablishmentOverview? get analyticsOverview => _analyticsOverview;

  /// Time-series trends for the selected establishment
  AnalyticsTrends? get analyticsTrends => _analyticsTrends;

  /// Whether analytics are currently loading
  bool get isLoadingAnalytics => _isLoadingAnalytics;

  /// Analytics error message
  String? get analyticsError => _analyticsError;

  /// Get establishments by status
  List<PartnerEstablishment> getByStatus(EstablishmentStatus status) {
    return _establishments.where((e) => e.status == status).toList();
  }

  /// Get approved establishments
  List<PartnerEstablishment> get approvedEstablishments =>
      getByStatus(EstablishmentStatus.approved);

  /// Get pending establishments
  List<PartnerEstablishment> get pendingEstablishments =>
      getByStatus(EstablishmentStatus.pending);

  /// Get rejected establishments
  List<PartnerEstablishment> get rejectedEstablishments =>
      getByStatus(EstablishmentStatus.rejected);

  // ============================================================================
  // Load Establishments
  // ============================================================================

  /// Load all partner's establishments
  Future<void> loadEstablishments() async {
    if (_isLoading) return;

    debugPrint('PartnerDashboard: Loading establishments...');
    _isLoading = true;
    _error = null;
    notifyListeners();

    final generation = _generation;
    try {
      final loaded = await _partnerService.getMyEstablishments();
      if (generation != _generation) return; // account switched mid-flight
      _establishments = loaded;
      _error = null;
      debugPrint('PartnerDashboard: Loaded ${_establishments.length} establishments');
    } catch (e) {
      if (generation != _generation) return;
      _error = userMessageOf(
        e,
        fallback: 'Не удалось загрузить заведения. Попробуйте ещё раз.',
      );
      debugPrint('PartnerDashboard: Error loading establishments: $_error');
      // Keep existing data on error if we have any
      if (!_isInitialized) {
        _establishments = [];
      }
    } finally {
      if (generation == _generation) {
        _isInitialized = true;
        _isLoading = false;
        notifyListeners();
      }
    }
  }

  /// Refresh establishments (for pull-to-refresh)
  Future<void> refresh() async {
    await loadEstablishments();
  }

  /// Initialize if not already done
  Future<void> initializeIfNeeded() async {
    if (!_isInitialized && !_isLoading) {
      await loadEstablishments();
    }
  }

  // ============================================================================
  // Load Establishment Details
  // ============================================================================

  /// Load details for a specific establishment
  Future<void> loadEstablishmentDetails(String id) async {
    _isLoadingDetails = true;
    _detailsError = null;
    notifyListeners();

    final generation = _generation;
    try {
      final details = await _partnerService.getEstablishmentDetails(id);
      if (generation != _generation) return; // account switched mid-flight
      _selectedEstablishment = details;
    } catch (e) {
      if (generation != _generation) return;
      _detailsError = userMessageOf(
        e,
        fallback: 'Не удалось загрузить заведение. Попробуйте ещё раз.',
      );
      // Fallback: use establishment from already-loaded list (always update, not ??=)
      _selectedEstablishment = _establishments
          .where((est) => est.id == id)
          .firstOrNull;
    } finally {
      if (generation == _generation) {
        _isLoadingDetails = false;
        notifyListeners();
      }
    }
  }

  /// Clear selected establishment
  void clearSelectedEstablishment() {
    _selectedEstablishment = null;
    notifyListeners();
  }

  // ============================================================================
  // Update Establishment
  // ============================================================================

  /// Update an establishment
  ///
  /// [failureMessage] — что прочтёт партнёр, если у отказа нет готовой фразы
  /// (сбой сервера, обрыв ответа). Метод общий, а фраза — по тому, что
  /// сохраняли: «Время работы сохранено» → «Не удалось сохранить время
  /// работы…». Поэтому её передаёт вызывающий экран, а не придумывает метод.
  Future<bool> updateEstablishment(
    String id,
    Map<String, dynamic> data, {
    required String failureMessage,
  }) async {
    try {
      final updated = await _partnerService.updateEstablishment(id, data);

      // Update in local list
      final index = _establishments.indexWhere((e) => e.id == id);
      if (index != -1) {
        // В ответе на правку нет `share_count` (он приходит только со списком):
        // без этого после сохранения значок на карточке показал бы 0.
        final before = _establishments[index];
        _establishments[index] = updated.filledFrom(before).copyWith(
              stats: updated.stats.withShares(before.stats.shares),
            );
      }

      // Update selected if it's the same. Из открытой карточки раздел «Медиа»
      // берёт фото и меню, а в ответе их нет.
      final opened = _selectedEstablishment;
      if (opened != null && opened.id == id) {
        _selectedEstablishment = updated.filledFrom(opened);
      }

      notifyListeners();
      return true;
    } catch (e) {
      return _actionFailed(e, failureMessage);
    }
  }

  // ============================================================================
  // Resubmit for Moderation
  // ============================================================================

  /// Resubmit a rejected/suspended establishment for moderation → pending
  /// Uses optimistic local update for instant UI feedback
  Future<bool> resubmitForModeration(String id) async {
    try {
      await _partnerService.submitForModeration(id);

      // Optimistic local update — status → pending, clear stale moderation notes
      final index = _establishments.indexWhere((e) => e.id == id);
      if (index != -1) {
        _establishments[index] = _establishments[index].copyWith(
          status: EstablishmentStatus.pending,
          clearModerationNotes: true,
        );
      }
      if (_selectedEstablishment?.id == id) {
        _selectedEstablishment = _selectedEstablishment!.copyWith(
          status: EstablishmentStatus.pending,
          clearModerationNotes: true,
        );
      }

      notifyListeners();
      return true;
    } catch (e) {
      return _actionFailed(
        e,
        'Не удалось отправить на модерацию. Попробуйте ещё раз.',
      );
    }
  }

  // ============================================================================
  // Suspend / Resume / Delete
  // ============================================================================

  /// Suspend an establishment (self-suspend by partner)
  /// Optimistic: active → suspended
  Future<bool> suspendEstablishment(String id) async {
    try {
      await _partnerService.suspendEstablishment(id);

      final index = _establishments.indexWhere((e) => e.id == id);
      if (index != -1) {
        _establishments[index] = _establishments[index].copyWith(
          status: EstablishmentStatus.suspended,
        );
      }
      if (_selectedEstablishment?.id == id) {
        _selectedEstablishment = _selectedEstablishment!.copyWith(
          status: EstablishmentStatus.suspended,
        );
      }

      notifyListeners();
      return true;
    } catch (e) {
      return _actionFailed(
        e,
        'Не удалось приостановить заведение. Попробуйте ещё раз.',
      );
    }
  }

  /// Resume a self-suspended establishment
  /// Optimistic: suspended → active
  Future<bool> resumeEstablishment(String id) async {
    try {
      await _partnerService.resumeEstablishment(id);

      final index = _establishments.indexWhere((e) => e.id == id);
      if (index != -1) {
        _establishments[index] = _establishments[index].copyWith(
          status: EstablishmentStatus.approved,
        );
      }
      if (_selectedEstablishment?.id == id) {
        _selectedEstablishment = _selectedEstablishment!.copyWith(
          status: EstablishmentStatus.approved,
        );
      }

      notifyListeners();
      return true;
    } catch (e) {
      return _actionFailed(
        e,
        'Не удалось отправить заявку на возобновление. Попробуйте ещё раз.',
      );
    }
  }

  /// Delete an establishment permanently
  Future<bool> deleteEstablishment(String id) async {
    try {
      await _partnerService.deleteEstablishment(id);
      _establishments.removeWhere((e) => e.id == id);
      if (_selectedEstablishment?.id == id) {
        _selectedEstablishment = null;
      }
      notifyListeners();
      return true;
    } catch (e) {
      return _actionFailed(
        e,
        'Не удалось удалить заведение. Попробуйте ещё раз.',
      );
    }
  }

  /// Отказ действия экрана заведения: текст — в [actionError], список и его
  /// [error] не трогаются.
  bool _actionFailed(Object error, String fallback) {
    _actionError = userMessageOf(error, fallback: fallback);
    notifyListeners();
    return false;
  }

  // ============================================================================
  // Analytics
  // ============================================================================

  /// Fetch analytics for the selected establishment with the given period.
  /// Called when period selector changes or when statistics screen opens.
  Future<void> fetchAnalytics(String establishmentId, String period) async {
    _analyticsPeriod = period;
    _isLoadingAnalytics = true;
    _analyticsError = null;
    notifyListeners();

    final generation = _generation;
    try {
      final overviews = await _partnerService.getAnalyticsOverview(period);
      if (generation != _generation) return; // account switched mid-flight
      _analyticsOverview = overviews
          .where((o) => o.establishmentId == establishmentId)
          .firstOrNull;

      final trends = await _partnerService.getAnalyticsTrends(
        establishmentId,
        period,
      );
      if (generation != _generation) return;
      _analyticsTrends = trends;
    } catch (e) {
      if (generation != _generation) return;
      _analyticsError = userMessageOf(
        e,
        fallback: 'Не удалось загрузить статистику. Попробуйте ещё раз.',
      );
      debugPrint('PartnerDashboard: Analytics error: $_analyticsError');
    } finally {
      if (generation == _generation) {
        _isLoadingAnalytics = false;
        notifyListeners();
      }
    }
  }

  /// Clear analytics state
  void clearAnalytics() {
    _analyticsOverview = null;
    _analyticsTrends = null;
    _analyticsError = null;
    _isLoadingAnalytics = false;
  }

  // ============================================================================
  // Error Handling
  // ============================================================================

  /// Clear the list error ([error]); [actionError] is overwritten by the
  /// next failed action and needs no clearing
  void clearError() {
    _error = null;
    notifyListeners();
  }

  // ============================================================================
  // Reset
  // ============================================================================

  /// Reset all state (on logout)
  void reset() {
    _establishments = [];
    _isLoading = false;
    _isInitialized = false;
    _error = null;
    _actionError = null;
    _selectedEstablishment = null;
    _isLoadingDetails = false;
    _detailsError = null;
    clearAnalytics();
    notifyListeners();
  }
}

import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../constants/api_endpoints.dart';
import '../constants/app_colors.dart';
import '../security/secure_storage.dart';
import 'api_service.dart';
import 'socket_service.dart';

class NotificationService {
  static const MethodChannel _channel =
      MethodChannel('com.yaalu.dating/native_notifications');

  static final GlobalKey<NavigatorState> navigatorKey = GlobalKey<NavigatorState>();

  static final StreamController<Map<String, dynamic>> _notificationStreamController =
      StreamController<Map<String, dynamic>>.broadcast();
  static Stream<Map<String, dynamic>> get onNotification => _notificationStreamController.stream;

  static final StreamController<Map<String, dynamic>> _tapStreamController =
      StreamController<Map<String, dynamic>>.broadcast();
  static Stream<Map<String, dynamic>> get onNotificationTap => _tapStreamController.stream;

  static bool _initialized = false;
  static String? _activeMatchId;
  static final Set<String> _recentNotifIds = <String>{};
  static Timer? _foregroundPollTimer;
  static OverlayEntry? _activePopupEntry;
  static Timer? _popupDismissTimer;
  static Map<String, dynamic>? _pendingTapData;

  static String? get activeMatchId => _activeMatchId;

  static Future<void> setActiveMatchId(String? matchId) async {
    _activeMatchId = matchId;
    try {
      await _channel.invokeMethod('setActiveMatchId', {'matchId': matchId});
    } catch (_) {}
  }

  /// Initialize notification permissions & native tap handler
  static Future<void> init() async {
    if (_initialized) return;
    _initialized = true;
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'onNotificationTapped') {
        final args = call.arguments;
        final rawPayload = args is Map ? args['payload']?.toString() : args?.toString();
        _dispatchNativeTap(rawPayload);
      }
    });
    try {
      final bool hasPerm = await hasPermission();
      if (!hasPerm) {
        await requestPermission();
      }
    } catch (_) {
      // Non-fatal permission request fallback
    }
  }

  /// Check if the app was launched by tapping a native push notification
  static Future<void> checkInitialNotificationTap() async {
    try {
      final rawPayload = await _channel.invokeMethod<String?>('getInitialNotificationPayload');
      if (rawPayload != null && rawPayload.isNotEmpty) {
        _dispatchNativeTap(rawPayload);
      }
    } catch (_) {}
  }

  static Map<String, dynamic>? consumePendingTap() {
    final pending = _pendingTapData;
    _pendingTapData = null;
    return pending;
  }

  static void _dispatchNativeTap(String? rawPayload) {
    if (rawPayload == null || rawPayload.trim().isEmpty) return;
    Map<String, dynamic> data;
    try {
      final trimmed = rawPayload.trim();
      if (trimmed.startsWith('{')) {
        data = Map<String, dynamic>.from(jsonDecode(trimmed) as Map);
      } else if (trimmed == 'NEW_LIKE' ||
          trimmed == 'NEW_SUPERLIKE' ||
          trimmed == 'NEW_MATCH' ||
          trimmed == 'VIP_ACTIVATED') {
        data = {'type': trimmed};
      } else {
        data = {'type': 'NEW_MESSAGE', 'matchId': trimmed};
      }
    } catch (_) {
      data = {'type': 'NEW_LIKE'};
    }

    if (_tapStreamController.hasListener) {
      _pendingTapData = null;
      _tapStreamController.add(data);
    } else {
      _pendingTapData = data;
    }
  }

  /// Persist auth session natively so background JobScheduler can poll for missed alerts
  static Future<void> syncAuthSession(String token, {bool fetchImmediately = false}) async {
    try {
      await _channel.invokeMethod('setAuthSession', {
        'token': token,
        'baseUrl': ApiEndpoints.baseUrl,
      });
    } catch (_) {}
    startForegroundPolling();
    if (fetchImmediately) {
      fetchPendingNotifications();
    }
  }

  /// Clear native auth session and cancel background polling on logout
  static Future<void> clearAuthSession() async {
    stopForegroundPolling();
    _activeMatchId = null;
    _pendingTapData = null;
    _recentNotifIds.clear();
    try {
      await _channel.invokeMethod('clearAuthSession');
    } catch (_) {}
  }

  static void startForegroundPolling() {
    _foregroundPollTimer?.cancel();
    _foregroundPollTimer = Timer.periodic(const Duration(seconds: 15), (_) {
      fetchPendingNotifications();
    });
  }

  static void stopForegroundPolling() {
    _foregroundPollTimer?.cancel();
    _foregroundPollTimer = null;
  }

  /// Check whether notification permission is granted
  static Future<bool> hasPermission() async {
    try {
      final bool? granted = await _channel.invokeMethod<bool>('hasPermission');
      return granted ?? true;
    } catch (_) {
      return true;
    }
  }

  /// Request runtime POST_NOTIFICATIONS permission
  static Future<bool> requestPermission() async {
    try {
      final bool? granted = await _channel.invokeMethod<bool>('requestPermission');
      return granted ?? true;
    } catch (_) {
      return true;
    }
  }

  /// Show a native system notification heads-up alert
  static Future<void> showNotification({
    required String title,
    required String body,
    String? payload,
    String? notifId,
    int? id,
  }) async {
    try {
      final intId = id ??
          (notifId != null
              ? (notifId.hashCode & 0x7FFFFFFF)
              : (DateTime.now().millisecondsSinceEpoch % 100000));
      await _channel.invokeMethod('showNotification', {
        'id': intId,
        'title': title,
        'body': body,
        'payload': payload ?? '',
        if (notifId != null) 'notifId': notifId,
      });
    } catch (_) {
      // Fallback silently
    }
  }

  /// Fetch any pending notifications missed while offline or backgrounded
  static Future<void> fetchPendingNotifications() async {
    try {
      final token = await SecureStorageService.getAccessToken();
      if (token == null || token.isEmpty) return;

      final res = await ApiService.get(ApiEndpoints.pendingNotifications);
      final list = res['data']?['notifications'] as List<dynamic>?;
      if (list == null || list.isEmpty) return;

      for (final raw in list) {
        if (raw is Map) {
          handleIncomingNotification(
            Map<String, dynamic>.from(raw),
            ackOnSocket: false,
          );
        }
      }
    } catch (_) {
      // Silent fallback on network errors
    }
  }

  /// Handle incoming notification payload from WebSocket or pending queue
  static void handleIncomingNotification(
    Map<String, dynamic> data, {
    bool ackOnSocket = true,
  }) {
    try {
      final notifId = data['id'] as String?;
      if (notifId != null && notifId.isNotEmpty) {
        if (_recentNotifIds.contains(notifId)) {
          return;
        }
        _recentNotifIds.add(notifId);
        if (_recentNotifIds.length > 100) {
          _recentNotifIds.remove(_recentNotifIds.first);
        }
        if (ackOnSocket) {
          SocketService.ackNotifications([notifId]);
        }
      }

      final matchId = data['matchId'] as String?;

      // If user is actively inside this match conversation, suppress the popup
      if (matchId != null && matchId.isNotEmpty && _activeMatchId == matchId) {
        return;
      }

      final type = data['type'] as String? ?? 'NEW_MESSAGE';
      final senderName = data['senderName'] as String? ?? 'Someone';
      final preview = data['preview'] as String? ??
          data['body'] as String? ??
          (type == 'NEW_MATCH'
              ? 'You have a new match on Yaalu!'
              : type == 'NEW_LIKE'
                  ? '$senderName liked your profile on Yaalu! 💕'
                  : type == 'NEW_SUPERLIKE'
                      ? '$senderName sent you a Super Like ⭐'
                      : 'Sent you a new message');
      final title = data['title'] as String? ??
          (type == 'NEW_MATCH'
              ? "It's a Match! 🎉"
              : type == 'NEW_LIKE'
                  ? 'Someone liked you! ❤️'
                  : type == 'NEW_SUPERLIKE'
                      ? 'You got a Super Like! ⭐'
                      : '$senderName 💕');

      final tapPayload = jsonEncode({
        'type': type,
        'matchId': matchId ?? '',
        'senderName': senderName,
      });

      showNotification(
        title: title,
        body: preview,
        payload: tapPayload,
        notifId: notifId,
      );

      _notificationStreamController.add(data);
      _showInAppPopup(title: title, body: preview, type: type, data: data);
    } catch (_) {}
  }

  static void _showInAppPopup({
    required String title,
    required String body,
    required String type,
    required Map<String, dynamic> data,
  }) {
    final overlay = navigatorKey.currentState?.overlay;
    if (overlay == null) return;

    _popupDismissTimer?.cancel();
    _activePopupEntry?.remove();
    _activePopupEntry = null;

    final IconData icon = type == 'NEW_LIKE'
        ? Icons.favorite_rounded
        : type == 'NEW_SUPERLIKE'
            ? Icons.star_rounded
            : type == 'NEW_MATCH'
                ? Icons.celebration_rounded
                : Icons.chat_bubble_rounded;

    final Color accentColor = type == 'NEW_SUPERLIKE'
        ? AppColors.vipGold
        : AppColors.coral;

    final entry = OverlayEntry(
      builder: (ctx) => Positioned(
        top: MediaQuery.of(ctx).padding.top + 10,
        left: 14,
        right: 14,
        child: Material(
          color: Colors.transparent,
          child: TweenAnimationBuilder<double>(
            tween: Tween(begin: -30, end: 0),
            duration: const Duration(milliseconds: 260),
            curve: Curves.easeOutCubic,
            builder: (_, offsetY, child) => Transform.translate(
              offset: Offset(0, offsetY),
              child: child,
            ),
            child: GestureDetector(
              onTap: () {
                _popupDismissTimer?.cancel();
                _activePopupEntry?.remove();
                _activePopupEntry = null;
                _tapStreamController.add(data);
              },
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
                decoration: BoxDecoration(
                  color: Colors.white,
                  borderRadius: BorderRadius.circular(20),
                  border: Border.all(color: accentColor.withValues(alpha: 0.35), width: 1.2),
                  boxShadow: [
                    BoxShadow(
                      color: Colors.black.withValues(alpha: 0.14),
                      blurRadius: 20,
                      offset: const Offset(0, 8),
                    ),
                  ],
                ),
                child: Row(
                  children: [
                    Container(
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: accentColor.withValues(alpha: 0.14),
                        shape: BoxShape.circle,
                      ),
                      child: Icon(icon, color: accentColor, size: 22),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontWeight: FontWeight.w800,
                              fontSize: 14.5,
                              color: AppColors.textPrimary,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            body,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 12.5,
                              color: AppColors.textSecondary,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 6),
                    GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      onTap: () {
                        _popupDismissTimer?.cancel();
                        _activePopupEntry?.remove();
                        _activePopupEntry = null;
                      },
                      child: const Padding(
                        padding: EdgeInsets.all(4),
                        child: Icon(Icons.close_rounded, size: 18, color: AppColors.textMuted),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );

    _activePopupEntry = entry;
    overlay.insert(entry);
    _popupDismissTimer = Timer(const Duration(seconds: 4), () {
      _activePopupEntry?.remove();
      _activePopupEntry = null;
    });
  }
}

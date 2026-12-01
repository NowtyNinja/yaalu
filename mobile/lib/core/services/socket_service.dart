import 'package:flutter/foundation.dart';
import 'package:socket_io_client/socket_io_client.dart' as IO;
import '../constants/api_endpoints.dart';
import '../security/secure_storage.dart';
import 'notification_service.dart';

class SocketService {
  static IO.Socket? _socket;
  static final List<VoidCallback> _connectListeners = [];

  static IO.Socket? get socket => _socket;

  static void addConnectListener(VoidCallback listener) {
    if (!_connectListeners.contains(listener)) {
      _connectListeners.add(listener);
    }
    if (_socket != null && _socket!.connected) {
      listener();
    }
  }

  static void removeConnectListener(VoidCallback listener) {
    _connectListeners.remove(listener);
  }

  static Future<void> connect() async {
    final token = await SecureStorageService.getAccessToken();
    if (token == null) return;

    if (_socket != null && _socket!.connected) return;

    if (_socket != null) {
      _socket!.dispose();
      _socket = null;
    }

    _socket = IO.io(
      ApiEndpoints.socketUrl,
      IO.OptionBuilder()
          .setTransports(['websocket', 'polling'])
          .disableAutoConnect()
          .setAuth({'token': token})
          .build(),
    );

    _attachNotificationListeners();
    _socket!.connect();

    _socket!.onConnect((_) {
      print('Yaalu WebSocket successfully connected!');
      _attachNotificationListeners();
      for (final listener in List<VoidCallback>.from(_connectListeners)) {
        listener();
      }
      NotificationService.fetchPendingNotifications();
    });

    _socket!.onDisconnect((_) {
      print('Yaalu WebSocket disconnected');
    });

    _socket!.onError((err) {
      print('Yaalu WebSocket error: $err');
    });
  }

  static void _attachNotificationListeners() {
    if (_socket == null) return;

    _socket!.off('match_notification');
    _socket!.off('push_notification');

    _socket!.on('match_notification', (data) {
      if (data is Map<String, dynamic>) {
        NotificationService.handleIncomingNotification(data);
      } else if (data is Map) {
        NotificationService.handleIncomingNotification(Map<String, dynamic>.from(data));
      }
    });

    _socket!.on('push_notification', (data) {
      if (data is Map<String, dynamic>) {
        NotificationService.handleIncomingNotification(data);
      } else if (data is Map) {
        NotificationService.handleIncomingNotification(Map<String, dynamic>.from(data));
      }
    });
  }

  static void ackNotifications(List<String> ids) {
    if (ids.isEmpty) return;
    _socket?.emit('ack_notifications', {'ids': ids});
  }

  static void joinMatchRoom(String matchId) {
    _socket?.emit('join_match_room', {'matchId': matchId});
  }

  static void leaveMatchRoom(String matchId) {
    _socket?.emit('leave_match_room', {'matchId': matchId});
  }

  static void sendTyping(String matchId, bool isTyping) {
    _socket?.emit(isTyping ? 'typing_start' : 'typing_stop', {'matchId': matchId});
  }

  static void disconnect() {
    _socket?.disconnect();
    _socket = null;
  }
}

import 'dart:async';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../../core/constants/app_colors.dart';
import '../../core/services/notification_service.dart';
import '../../providers/auth_provider.dart';
import '../../providers/chat_provider.dart';
import '../../providers/vip_provider.dart';
import '../discovery/discovery_screen.dart';
import '../search/search_screen.dart';
import '../chat/chat_list_screen.dart';
import '../chat/conversation_screen.dart';
import '../vip/vip_paywall_screen.dart';
import '../profile/profile_screen.dart';

class MainNavigationScreen extends StatefulWidget {
  const MainNavigationScreen({super.key});

  @override
  State<MainNavigationScreen> createState() => _MainNavigationScreenState();
}

class _MainNavigationScreenState extends State<MainNavigationScreen> {
  int _currentIndex = 0;
  StreamSubscription<Map<String, dynamic>>? _notifSub;
  StreamSubscription<Map<String, dynamic>>? _notifTapSub;

  final List<Widget> _screens = const [
    DiscoveryScreen(),
    SearchScreen(),
    ChatListScreen(),
    VipPaywallScreen(),
    ProfileScreen(),
  ];

  @override
  void initState() {
    super.initState();
    _notifSub = NotificationService.onNotification.listen((data) {
      if (!mounted) return;
      final type = data['type']?.toString() ?? '';
      if (type == 'NEW_MATCH' || type == 'NEW_MESSAGE') {
        context.read<ChatProvider>().fetchMatches();
      } else if (type == 'NEW_LIKE' || type == 'NEW_SUPERLIKE') {
        final auth = context.read<AuthProvider>();
        if (auth.canSeeWhoLikedMe) {
          context.read<VipProvider>().fetchWhoLikedMe();
        }
      }
    });

    _notifTapSub = NotificationService.onNotificationTap.listen(_handleNotificationTap);

    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted) return;
      final auth = context.read<AuthProvider>();
      if (auth.canSeeWhoLikedMe) {
        context.read<VipProvider>().fetchWhoLikedMe();
      }
      await NotificationService.checkInitialNotificationTap();
      final pendingTap = NotificationService.consumePendingTap();
      if (pendingTap != null && mounted) {
        await _handleNotificationTap(pendingTap);
      }
      await NotificationService.fetchPendingNotifications();
    });
  }

  Future<void> _handleNotificationTap(Map<String, dynamic> data) async {
    if (!mounted) return;
    final type = data['type']?.toString() ?? '';
    final matchId = data['matchId']?.toString() ?? '';
    if (type == 'NEW_LIKE' || type == 'NEW_SUPERLIKE' || type == 'VIP_ACTIVATED') {
      setState(() => _currentIndex = 3);
      final auth = context.read<AuthProvider>();
      if (auth.canSeeWhoLikedMe) {
        context.read<VipProvider>().fetchWhoLikedMe();
      }
    } else if (type == 'NEW_MATCH' || type == 'NEW_MESSAGE') {
      final chat = context.read<ChatProvider>();
      await chat.fetchMatches();
      if (!mounted) return;
      if (matchId.isNotEmpty) {
        final match = chat.matches.where((m) => m.id == matchId).firstOrNull;
        if (match != null) {
          Navigator.of(context).push(
            MaterialPageRoute(builder: (_) => ConversationScreen(match: match)),
          );
          return;
        }
      }
      setState(() => _currentIndex = 2);
    }
  }

  @override
  void dispose() {
    _notifSub?.cancel();
    _notifTapSub?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: AppColors.background,
      body: IndexedStack(
        index: _currentIndex,
        children: _screens,
      ),
      bottomNavigationBar: Container(
        decoration: BoxDecoration(
          color: Colors.white,
          border: const Border(top: BorderSide(color: AppColors.borderLight, width: 0.8)),
          boxShadow: [
            BoxShadow(
              color: Colors.black.withValues(alpha: 0.04),
              blurRadius: 20,
              offset: const Offset(0, -4),
            ),
          ],
        ),
        child: SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 4),
            child: BottomNavigationBar(
              backgroundColor: Colors.white,
              elevation: 0,
              currentIndex: _currentIndex,
              selectedItemColor: AppColors.coral,
              unselectedItemColor: AppColors.textMuted,
              selectedLabelStyle: const TextStyle(fontWeight: FontWeight.w800, fontSize: 11, letterSpacing: -0.2),
              unselectedLabelStyle: const TextStyle(fontWeight: FontWeight.w600, fontSize: 10),
              type: BottomNavigationBarType.fixed,
              onTap: (index) => setState(() => _currentIndex = index),
              items: const [
                BottomNavigationBarItem(
                  icon: Padding(
                    padding: EdgeInsets.only(bottom: 2),
                    child: Icon(Icons.style_outlined, size: 24),
                  ),
                  activeIcon: Padding(
                    padding: EdgeInsets.only(bottom: 2),
                    child: Icon(Icons.style_rounded, color: AppColors.coral, size: 25),
                  ),
                  label: 'Discover',
                ),
                BottomNavigationBarItem(
                  icon: Padding(
                    padding: EdgeInsets.only(bottom: 2),
                    child: Icon(Icons.search_rounded, size: 24),
                  ),
                  activeIcon: Padding(
                    padding: EdgeInsets.only(bottom: 2),
                    child: Icon(Icons.saved_search_rounded, color: AppColors.coral, size: 26),
                  ),
                  label: 'Explore',
                ),
                BottomNavigationBarItem(
                  icon: Padding(
                    padding: EdgeInsets.only(bottom: 2),
                    child: Icon(Icons.chat_bubble_outline_rounded, size: 23),
                  ),
                  activeIcon: Padding(
                    padding: EdgeInsets.only(bottom: 2),
                    child: Icon(Icons.chat_bubble_rounded, color: AppColors.coral, size: 24),
                  ),
                  label: 'Chats',
                ),
                BottomNavigationBarItem(
                  icon: Padding(
                    padding: EdgeInsets.only(bottom: 2),
                    child: Icon(Icons.workspace_premium_outlined, size: 24),
                  ),
                  activeIcon: Padding(
                    padding: EdgeInsets.only(bottom: 2),
                    child: Icon(Icons.workspace_premium_rounded, color: AppColors.vipGold, size: 25),
                  ),
                  label: 'VIP',
                ),
                BottomNavigationBarItem(
                  icon: Padding(
                    padding: EdgeInsets.only(bottom: 2),
                    child: Icon(Icons.person_outline_rounded, size: 24),
                  ),
                  activeIcon: Padding(
                    padding: EdgeInsets.only(bottom: 2),
                    child: Icon(Icons.person_rounded, color: AppColors.coral, size: 25),
                  ),
                  label: 'Profile',
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

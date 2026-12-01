import 'dart:async';
import 'dart:io';
import 'dart:ui';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import '../../core/constants/app_colors.dart';
import '../../core/constants/api_endpoints.dart';
import '../../core/services/api_service.dart';
import '../../core/services/native_audio_service.dart';
import '../../core/services/native_image_picker.dart';
import '../../models/match_model.dart';
import '../../providers/auth_provider.dart';
import '../../providers/chat_provider.dart';

class ConversationScreen extends StatefulWidget {
  final MatchModel match;
  const ConversationScreen({super.key, required this.match});

  @override
  State<ConversationScreen> createState() => _ConversationScreenState();
}

class _ConversationScreenState extends State<ConversationScreen> {
  final _messageController = TextEditingController();
  bool _isSending = false;
  bool _isUploadingPhoto = false;

  // Real Audio Recording State
  bool _isRecording = false;
  int _recordSeconds = 0;
  Timer? _recordTimer;
  String? _recordedLocalPath;

  // Audio Playback State
  String? _playingMessageId;
  bool _isLoadingAudio = false;
  StreamSubscription? _audioCompleteSub;
  StreamSubscription? _audioErrorSub;

  @override
  void initState() {
    super.initState();
    NativeAudioService.init();
    _audioCompleteSub = NativeAudioService.onAudioCompleted.listen((path) {
      if (mounted) {
        setState(() {
          _playingMessageId = null;
          _isLoadingAudio = false;
        });
      }
    });
    _audioErrorSub = NativeAudioService.onAudioError.listen((_) {
      if (mounted) {
        setState(() {
          _playingMessageId = null;
          _isLoadingAudio = false;
        });
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Could not play audio file.'),
            backgroundColor: AppColors.passRed,
          ),
        );
      }
    });

    WidgetsBinding.instance.addPostFrameCallback((_) {
      context.read<ChatProvider>().openConversation(widget.match.id);
    });
  }

  @override
  void dispose() {
    _recordTimer?.cancel();
    _audioCompleteSub?.cancel();
    _audioErrorSub?.cancel();
    NativeAudioService.stopAudio();
    _messageController.dispose();
    super.dispose();
  }

  void _sendText() async {
    final text = _messageController.text.trim();
    if (text.isEmpty || _isSending) return;

    setState(() => _isSending = true);
    _messageController.clear();

    try {
      await context.read<ChatProvider>().sendMessage(text);
    } finally {
      if (mounted) setState(() => _isSending = false);
    }
  }

  // Start Real Voice Recording
  void _startVoiceRecording() async {
    final hasPerm = await NativeAudioService.requestPermission();
    if (!hasPerm) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Microphone permission is required to record voice notes.'),
            backgroundColor: AppColors.passRed,
          ),
        );
      }
      return;
    }

    final path = await NativeAudioService.startRecording();
    if (path == null || path.isEmpty) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Could not start microphone recording. Please try again.'),
            backgroundColor: AppColors.passRed,
          ),
        );
      }
      return;
    }

    if (!mounted) return;
    setState(() {
      _isRecording = true;
      _recordSeconds = 0;
      _recordedLocalPath = path;
    });

    _recordTimer?.cancel();
    _recordTimer = Timer.periodic(const Duration(seconds: 1), (timer) {
      if (mounted) {
        setState(() => _recordSeconds += 1);
      }
    });
  }

  // Cancel Voice Recording
  void _cancelVoiceRecording() async {
    _recordTimer?.cancel();
    await NativeAudioService.cancelRecording();
    if (!mounted) return;
    setState(() {
      _isRecording = false;
      _recordSeconds = 0;
      _recordedLocalPath = null;
    });
  }

  // Stop Recording and Send Voice Note
  void _sendVoiceRecording() async {
    _recordTimer?.cancel();
    setState(() {
      _isRecording = false;
      _isSending = true;
    });

    try {
      final recResult = await NativeAudioService.stopRecording();
      final localFile = recResult?.localPath ?? _recordedLocalPath;
      final duration = recResult?.durationSeconds ?? (_recordSeconds > 0 ? _recordSeconds : 1);

      if (localFile == null || localFile.isEmpty) {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(
              content: Text('Recording failed or too short. Hold/record at least 1 second.'),
              backgroundColor: AppColors.passRed,
            ),
          );
        }
        return;
      }

      // Upload audio to server
      final audioUrl = await NativeAudioService.uploadVoiceNote(localFile, duration);
      if (audioUrl == null || audioUrl.isEmpty) {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(
              content: Text('Failed to upload voice note. Please check your internet connection.'),
              backgroundColor: AppColors.passRed,
            ),
          );
        }
        return;
      }

      final min = duration ~/ 60;
      final sec = duration % 60;
      final durationLabel = '$min:${sec.toString().padLeft(2, '0')}';

      await context.read<ChatProvider>().sendMessage(
            'Voice Note ($durationLabel)',
            mediaUrl: audioUrl,
            isVoiceNote: true,
          );
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Error sending voice note. Please try again.'),
            backgroundColor: AppColors.passRed,
          ),
        );
      }
    } finally {
      if (mounted) {
        setState(() {
          _isSending = false;
          _recordSeconds = 0;
          _recordedLocalPath = null;
        });
      }
    }
  }

  // Toggle Audio Playback
  void _togglePlayAudio(MessageModel msg) async {
    if (_playingMessageId == msg.id) {
      await NativeAudioService.stopAudio();
      setState(() {
        _playingMessageId = null;
        _isLoadingAudio = false;
      });
      return;
    }

    final audioPath = msg.mediaUrl ?? '';
    if (audioPath.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Voice recording file is missing for this message.'),
          backgroundColor: AppColors.passRed,
        ),
      );
      return;
    }

    setState(() {
      _playingMessageId = msg.id;
      _isLoadingAudio = true;
    });

    final ok = await NativeAudioService.playAudio(audioPath);
    if (!mounted) return;

    if (!ok) {
      setState(() {
        _playingMessageId = null;
        _isLoadingAudio = false;
      });
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Unable to play voice message. Please check your connection or volume.'),
          backgroundColor: AppColors.passRed,
        ),
      );
    } else {
      setState(() => _isLoadingAudio = false);
      if (NativeAudioService.lastPlaybackWasMuted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Your phone media volume is muted. Turn up volume to hear voice messages.'),
            duration: Duration(seconds: 3),
          ),
        );
      }
    }
  }

  // Pick & Send Photo in Chat
  void _showPhotoPickerOptions() {
    showModalBottomSheet(
      context: context,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (ctx) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 18),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                width: 42,
                height: 4,
                decoration: BoxDecoration(
                  color: AppColors.borderLight,
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
              const SizedBox(height: 16),
              const Text(
                'Send Photo',
                style: TextStyle(fontSize: 18, fontWeight: FontWeight.w800, color: AppColors.textPrimary),
              ),
              const SizedBox(height: 14),
              ListTile(
                leading: Container(
                  padding: const EdgeInsets.all(10),
                  decoration: BoxDecoration(
                    color: AppColors.coralLight,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: const Icon(Icons.photo_library_rounded, color: AppColors.coral),
                ),
                title: const Text('Choose from Gallery', style: TextStyle(fontWeight: FontWeight.w700)),
                subtitle: const Text('Select an existing photo from your phone'),
                onTap: () {
                  Navigator.pop(ctx);
                  _pickAndPreviewPhoto(fromCamera: false);
                },
              ),
              const SizedBox(height: 6),
              ListTile(
                leading: Container(
                  padding: const EdgeInsets.all(10),
                  decoration: BoxDecoration(
                    color: const Color(0xFFE0F2FE),
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: const Icon(Icons.camera_alt_rounded, color: AppColors.superLikeBlue),
                ),
                title: const Text('Take a Photo', style: TextStyle(fontWeight: FontWeight.w700)),
                subtitle: const Text('Capture a photo using your camera'),
                onTap: () {
                  Navigator.pop(ctx);
                  _pickAndPreviewPhoto(fromCamera: true);
                },
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _pickAndPreviewPhoto({required bool fromCamera}) async {
    final path = fromCamera
        ? await NativeImagePicker.takePhoto(frontCamera: false)
        : await NativeImagePicker.pickFromGallery();
    if (path == null || path.isEmpty || !mounted) return;

    final file = File(path);
    if (!file.existsSync() || file.lengthSync() == 0) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Selected photo could not be loaded. Please try another photo.'),
          backgroundColor: AppColors.passRed,
        ),
      );
      return;
    }

    final captionCtrl = TextEditingController();
    bool blurForPrivacy = false;

    await showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setModalState) => Padding(
          padding: EdgeInsets.only(
            left: 20,
            right: 20,
            top: 16,
            bottom: MediaQuery.of(ctx).viewInsets.bottom + 20,
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                width: 42,
                height: 4,
                decoration: BoxDecoration(
                  color: AppColors.borderLight,
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
              const SizedBox(height: 14),
              const Text(
                'Preview Photo',
                style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: AppColors.textPrimary),
              ),
              const SizedBox(height: 12),
              ClipRRect(
                borderRadius: BorderRadius.circular(18),
                child: Image.file(
                  file,
                  height: 240,
                  width: double.infinity,
                  fit: BoxFit.cover,
                ),
              ),
              const SizedBox(height: 12),
              SwitchListTile.adaptive(
                contentPadding: EdgeInsets.zero,
                activeColor: AppColors.coral,
                title: const Text('Blur photo for privacy', style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600)),
                subtitle: const Text('Recipient taps to reveal', style: TextStyle(fontSize: 11.5)),
                value: blurForPrivacy,
                onChanged: (v) => setModalState(() => blurForPrivacy = v),
              ),
              TextField(
                controller: captionCtrl,
                decoration: InputDecoration(
                  hintText: 'Add a caption (optional)...',
                  fillColor: AppColors.surface,
                  filled: true,
                  border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(16),
                    borderSide: BorderSide.none,
                  ),
                ),
              ),
              const SizedBox(height: 14),
              Row(
                children: [
                  Expanded(
                    child: OutlinedButton(
                      onPressed: () => Navigator.pop(ctx),
                      child: const Text('Cancel'),
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: ElevatedButton.icon(
                      style: ElevatedButton.styleFrom(backgroundColor: AppColors.coral),
                      onPressed: () {
                        final caption = captionCtrl.text.trim();
                        Navigator.pop(ctx);
                        _uploadAndSendPhoto(path, caption, blurForPrivacy);
                      },
                      icon: const Icon(Icons.send_rounded, color: Colors.white, size: 18),
                      label: const Text('Send Photo', style: TextStyle(color: Colors.white, fontWeight: FontWeight.bold)),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
    Future.delayed(const Duration(milliseconds: 300), captionCtrl.dispose);
  }

  Future<void> _uploadAndSendPhoto(String localPath, String caption, bool isBlurred) async {
    if (_isSending) return;
    setState(() {
      _isSending = true;
      _isUploadingPhoto = true;
    });

    try {
      final uploadRes = await ApiService.uploadMultipart(
        ApiEndpoints.uploadChatPhoto,
        localPath,
        fieldName: 'photo',
      );
      final photoUrl = uploadRes['data']?['photoUrl']?.toString() ?? '';
      if (photoUrl.isEmpty) {
        throw Exception('Photo upload failed');
      }

      if (!mounted) return;
      final ok = await context.read<ChatProvider>().sendMessage(
            caption.isEmpty ? '[Photo]' : caption,
            mediaUrl: photoUrl,
            isVoiceNote: false,
            isBlurred: isBlurred,
          );
      if (!ok && mounted) {
        throw Exception('Message delivery failed');
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('Failed to send photo: ${e.toString().replaceAll('Exception: ', '')}'),
            backgroundColor: AppColors.passRed,
          ),
        );
      }
    } finally {
      if (mounted) {
        setState(() {
          _isSending = false;
          _isUploadingPhoto = false;
        });
      }
    }
  }

  void _openFullScreenPhoto(String imageUrl) {
    showDialog(
      context: context,
      barrierColor: Colors.black87,
      builder: (ctx) => Dialog(
        backgroundColor: Colors.transparent,
        insetPadding: EdgeInsets.zero,
        child: Stack(
          children: [
            Center(
              child: InteractiveViewer(
                minScale: 0.8,
                maxScale: 4.0,
                child: Image.network(
                  imageUrl,
                  fit: BoxFit.contain,
                  loadingBuilder: (_, child, progress) {
                    if (progress == null) return child;
                    return const CircularProgressIndicator(color: Colors.white);
                  },
                  errorBuilder: (_, __, ___) => const Icon(
                    Icons.broken_image_rounded,
                    color: Colors.white54,
                    size: 64,
                  ),
                ),
              ),
            ),
            Positioned(
              top: 40,
              right: 16,
              child: IconButton(
                style: IconButton.styleFrom(backgroundColor: Colors.black54),
                icon: const Icon(Icons.close_rounded, color: Colors.white, size: 28),
                onPressed: () => Navigator.pop(ctx),
              ),
            ),
          ],
        ),
      ),
    );
  }

  void _showReportDialog() {
    showDialog(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: Colors.white,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(24)),
        title: const Text(
          'Safety & Moderation',
          style: TextStyle(color: AppColors.textPrimary, fontWeight: FontWeight.bold),
        ),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: Container(
                padding: const EdgeInsets.all(8),
                decoration: BoxDecoration(
                  color: AppColors.passRedLight,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: const Icon(Icons.flag_rounded, color: AppColors.passRed, size: 20),
              ),
              title: const Text('Report User', style: TextStyle(color: AppColors.textPrimary, fontWeight: FontWeight.w600)),
              onTap: () async {
                Navigator.of(ctx).pop();
                try {
                  await ApiService.post(ApiEndpoints.reportUser, {
                    'reportedUserId': widget.match.otherUser.userId,
                    'reason': 'harassment',
                    'description': 'Reported from chat screen',
                  });
                  if (mounted) {
                    ScaffoldMessenger.of(context).showSnackBar(
                      const SnackBar(content: Text('Report submitted. We take safety very seriously.')),
                    );
                  }
                } catch (_) {}
              },
            ),
            const SizedBox(height: 8),
            ListTile(
              leading: Container(
                padding: const EdgeInsets.all(8),
                decoration: BoxDecoration(
                  color: const Color(0xFFFFF8E1),
                  borderRadius: BorderRadius.circular(10),
                ),
                child: const Icon(Icons.block_rounded, color: AppColors.vipGold, size: 20),
              ),
              title: const Text('Block User', style: TextStyle(color: AppColors.textPrimary, fontWeight: FontWeight.w600)),
              onTap: () async {
                Navigator.of(ctx).pop();
                try {
                  await ApiService.post(ApiEndpoints.blockUser, {
                    'targetUserId': widget.match.otherUser.userId,
                  });
                  if (mounted) {
                    Navigator.of(context).pop();
                    ScaffoldMessenger.of(context).showSnackBar(
                      const SnackBar(content: Text('User blocked. You will no longer see each other.')),
                    );
                  }
                } catch (_) {}
              },
            ),
          ],
        ),
      ),
    );
  }

  void _showDateRatingDialog() {
    int selectedStars = 5;
    final List<String> availableTags = [
      '🌟 Great Conversation',
      '🤝 Polite & Respectful',
      '📸 Looks Like Photos',
      '⏰ Showed Up On Time',
      '🛡️ Felt 100% Safe',
      '☕ Friendly Vibe',
    ];
    final Set<String> selectedTags = {'🤝 Polite & Respectful', '🛡️ Felt 100% Safe'};
    final reviewController = TextEditingController();

    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.white,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setModalState) => Padding(
          padding: EdgeInsets.only(
            left: 24,
            right: 24,
            top: 20,
            bottom: MediaQuery.of(ctx).viewInsets.bottom + 24,
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Center(
                child: Container(
                  width: 44,
                  height: 4,
                  decoration: BoxDecoration(
                    color: AppColors.borderLight,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
              const SizedBox(height: 18),
              Row(
                children: [
                  const Icon(Icons.star_rounded, color: AppColors.vipGold, size: 28),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      'Rate Date with ${widget.match.otherUser.displayName}',
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 19,
                        fontWeight: FontWeight.bold,
                        color: AppColors.textPrimary,
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 6),
              const Text(
                'Help keep the Yaalu dating community safe, respectful, and verified.',
                style: TextStyle(fontSize: 13, color: AppColors.textSecondary),
              ),
              const SizedBox(height: 18),

              // Star Selector
              Center(
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: List.generate(5, (index) {
                    final starIndex = index + 1;
                    return IconButton(
                      icon: Icon(
                        starIndex <= selectedStars ? Icons.star_rounded : Icons.star_outline_rounded,
                        color: AppColors.vipGold,
                        size: 38,
                      ),
                      onPressed: () {
                        setModalState(() => selectedStars = starIndex);
                      },
                    );
                  }),
                ),
              ),
              const SizedBox(height: 14),

              // Compliment Tags
              const Text(
                'Compliments & Safety Feedback',
                style: TextStyle(color: AppColors.textSecondary, fontSize: 13, fontWeight: FontWeight.bold),
              ),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: availableTags.map((tag) {
                  final isSelected = selectedTags.contains(tag);
                  return FilterChip(
                    label: Text(tag),
                    selected: isSelected,
                    selectedColor: AppColors.coralLight,
                    backgroundColor: AppColors.surface,
                    checkmarkColor: AppColors.coral,
                    labelStyle: TextStyle(
                      color: isSelected ? AppColors.coral : AppColors.textPrimary,
                      fontSize: 12,
                      fontWeight: isSelected ? FontWeight.bold : FontWeight.normal,
                    ),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(16),
                      side: BorderSide(
                        color: isSelected ? AppColors.coral : AppColors.borderLight,
                      ),
                    ),
                    onSelected: (selected) {
                      setModalState(() {
                        if (selected) {
                          selectedTags.add(tag);
                        } else {
                          selectedTags.remove(tag);
                        }
                      });
                    },
                  );
                }).toList(),
              ),
              const SizedBox(height: 16),

              TextField(
                controller: reviewController,
                maxLines: 2,
                decoration: InputDecoration(
                  hintText: 'Add an optional note about your date experience...',
                  hintStyle: const TextStyle(fontSize: 13, color: AppColors.textMuted),
                  fillColor: AppColors.surface,
                  border: OutlineInputBorder(borderRadius: BorderRadius.circular(16), borderSide: BorderSide.none),
                ),
              ),
              const SizedBox(height: 18),

              SizedBox(
                width: double.infinity,
                child: ElevatedButton(
                  style: ElevatedButton.styleFrom(backgroundColor: AppColors.coral),
                  onPressed: () async {
                    Navigator.of(ctx).pop();
                    try {
                      await ApiService.post(ApiEndpoints.rateDate, {
                        'ratedUserId': widget.match.otherUser.userId,
                        'rating': selectedStars,
                        'tags': selectedTags.toList(),
                        'comment': reviewController.text.trim(),
                      });
                      if (mounted) {
                        ScaffoldMessenger.of(context).showSnackBar(
                          const SnackBar(
                            content: Text('🌟 Thank you! Your verified date rating has been recorded.'),
                            backgroundColor: AppColors.onlineGreen,
                          ),
                        );
                      }
                    } catch (_) {}
                  },
                  child: const Text('Submit Rating & Badge Points'),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final chat = context.watch<ChatProvider>();
    final auth = context.watch<AuthProvider>();
    final otherUser = widget.match.otherUser;
    final messages = chat.currentMessages;
    final photo = otherUser.photos.isNotEmpty ? ApiEndpoints.resolveImageUrl(otherUser.photos[0]) : '';

    return Scaffold(
      backgroundColor: AppColors.background,
      appBar: AppBar(
        backgroundColor: Colors.white,
        elevation: 0.8,
        titleSpacing: 0,
        leading: IconButton(
          icon: const Icon(Icons.arrow_back_ios_new_rounded, color: AppColors.textPrimary, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Row(
          children: [
            Stack(
              alignment: Alignment.bottomRight,
              children: [
                CircleAvatar(
                  radius: 20,
                  backgroundColor: AppColors.coralLight,
                  backgroundImage: photo.isNotEmpty ? NetworkImage(photo) : null,
                  child: photo.isEmpty ? const Icon(Icons.person, color: AppColors.coral, size: 22) : null,
                ),
                Container(
                  width: 11,
                  height: 11,
                  decoration: BoxDecoration(
                    color: AppColors.onlineGreen,
                    shape: BoxShape.circle,
                    border: Border.all(color: Colors.white, width: 2),
                  ),
                ),
              ],
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Flexible(
                        child: Text(
                          otherUser.displayName,
                          overflow: TextOverflow.ellipsis,
                          maxLines: 1,
                          style: const TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w800,
                            color: AppColors.textPrimary,
                            letterSpacing: -0.3,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const Text(
                    'Active Now',
                    style: TextStyle(fontSize: 11, color: AppColors.onlineGreen, fontWeight: FontWeight.w700),
                  ),
                ],
              ),
            ),
          ],
        ),
        actions: [
          IconButton(
            icon: const Icon(Icons.star_rounded, color: AppColors.vipGold, size: 26),
            tooltip: 'Rate Date',
            onPressed: _showDateRatingDialog,
          ),
          IconButton(
            icon: const Icon(Icons.shield_outlined, color: AppColors.textSecondary, size: 22),
            tooltip: 'Safety & Moderation',
            onPressed: _showReportDialog,
          ),
        ],
      ),
      body: SafeArea(
        child: Column(
          children: [
            // Messages List
            Expanded(
              child: chat.isLoading
                  ? const Center(child: CircularProgressIndicator(color: AppColors.coral))
                  : messages.isEmpty
                      ? _buildStartConversationView()
                      : ListView.builder(
                          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
                          itemCount: messages.length,
                          itemBuilder: (ctx, index) {
                            final msg = messages[index];
                            final isMe = msg.senderId == auth.user?.id;
                            return _buildMessageBubble(msg, isMe);
                          },
                        ),
            ),

            // Typing Indicator
            if (chat.isOtherUserTyping)
              Padding(
                padding: const EdgeInsets.only(left: 20, bottom: 8),
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                    decoration: BoxDecoration(
                      color: Colors.white,
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(color: AppColors.borderLight),
                      boxShadow: AppColors.softShadow,
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const SizedBox(
                          width: 12,
                          height: 12,
                          child: CircularProgressIndicator(strokeWidth: 2, color: AppColors.coral),
                        ),
                        const SizedBox(width: 8),
                        Text(
                          '${otherUser.displayName} is typing...',
                          style: const TextStyle(fontSize: 12, color: AppColors.coral, fontWeight: FontWeight.w700),
                        ),
                      ],
                    ),
                  ),
                ),
              ),

            if (_isUploadingPhoto)
              Container(
                width: double.infinity,
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
                color: AppColors.coralLight,
                child: const Row(
                  children: [
                    SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(strokeWidth: 2, color: AppColors.coral),
                    ),
                    SizedBox(width: 10),
                    Text(
                      'Sending photo...',
                      style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, color: AppColors.coral),
                    ),
                  ],
                ),
              ),

            // Bottom Input / Voice Recording Bar
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              decoration: BoxDecoration(
                color: Colors.white,
                border: const Border(top: BorderSide(color: AppColors.borderLight, width: 0.8)),
                boxShadow: [
                  BoxShadow(
                    color: Colors.black.withValues(alpha: 0.04),
                    blurRadius: 10,
                    offset: const Offset(0, -2),
                  ),
                ],
              ),
              child: _isRecording ? _buildRecordingBar() : _buildNormalInputBar(),
            ),
          ],
        ),
      ),
    );
  }

  // Normal Chat Input Bar
  Widget _buildNormalInputBar() {
    return Row(
      children: [
        // Photo Attachment Button
        GestureDetector(
          onTap: _isSending ? null : _showPhotoPickerOptions,
          child: Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: const Color(0xFFE0F2FE),
              shape: BoxShape.circle,
              border: Border.all(color: AppColors.superLikeBlue.withValues(alpha: 0.25)),
            ),
            child: const Icon(Icons.photo_camera_rounded, color: AppColors.superLikeBlue, size: 21),
          ),
        ),
        const SizedBox(width: 8),

        // Voice Note Mic Button (Tapping starts recording)
        GestureDetector(
          onTap: _isSending ? null : _startVoiceRecording,
          child: Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: AppColors.coralLight,
              shape: BoxShape.circle,
              border: Border.all(color: AppColors.coral.withValues(alpha: 0.2)),
            ),
            child: const Icon(Icons.mic_rounded, color: AppColors.coral, size: 21),
          ),
        ),
        const SizedBox(width: 8),

        // Text input field
        Expanded(
          child: Container(
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(24),
            ),
            child: TextField(
              controller: _messageController,
              style: const TextStyle(color: AppColors.textPrimary, fontSize: 15),
              decoration: const InputDecoration(
                hintText: 'Type a message...',
                hintStyle: TextStyle(color: AppColors.textMuted, fontSize: 14),
                fillColor: Colors.transparent,
                contentPadding: EdgeInsets.symmetric(horizontal: 18, vertical: 10),
                border: InputBorder.none,
                enabledBorder: InputBorder.none,
                focusedBorder: InputBorder.none,
              ),
              onSubmitted: (_) => _sendText(),
            ),
          ),
        ),
        const SizedBox(width: 10),

        // Send Button
        Container(
          decoration: const BoxDecoration(
            gradient: AppColors.coralGradient,
            shape: BoxShape.circle,
          ),
          child: IconButton(
            icon: _isSending
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                  )
                : const Icon(Icons.send_rounded, color: Colors.white, size: 19),
            onPressed: _isSending ? null : _sendText,
          ),
        ),
      ],
    );
  }

  // Active Voice Note Recording Dock
  Widget _buildRecordingBar() {
    final minutes = _recordSeconds ~/ 60;
    final seconds = _recordSeconds % 60;
    final timerText = '$minutes:${seconds.toString().padLeft(2, '0')}';

    return Row(
      children: [
        // Pulsing Red Recording Indicator
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
          decoration: BoxDecoration(
            color: const Color(0xFFFEE2E2),
            borderRadius: BorderRadius.circular(20),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                width: 10,
                height: 10,
                decoration: const BoxDecoration(
                  color: AppColors.passRed,
                  shape: BoxShape.circle,
                ),
              ),
              const SizedBox(width: 8),
              Text(
                timerText,
                style: const TextStyle(
                  color: AppColors.passRed,
                  fontWeight: FontWeight.w900,
                  fontSize: 14,
                  letterSpacing: 0.5,
                ),
              ),
            ],
          ),
        ),
        const SizedBox(width: 12),

        // Live Simulated Audio Waveform
        Expanded(
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: List.generate(8, (i) {
              final heights = [10.0, 18.0, 14.0, 24.0, 12.0, 20.0, 16.0, 8.0];
              final factor = ((_recordSeconds + i) % 4) + 1;
              return Container(
                width: 3.5,
                height: heights[i] * (0.6 + factor * 0.15),
                margin: const EdgeInsets.symmetric(horizontal: 2),
                decoration: BoxDecoration(
                  color: AppColors.coral,
                  borderRadius: BorderRadius.circular(2),
                ),
              );
            }),
          ),
        ),

        // Cancel Recording Button
        IconButton(
          icon: const Icon(Icons.delete_outline_rounded, color: AppColors.textMuted, size: 24),
          tooltip: 'Cancel',
          onPressed: _cancelVoiceRecording,
        ),

        // Send Voice Note Button
        Container(
          decoration: const BoxDecoration(
            gradient: AppColors.coralGradient,
            shape: BoxShape.circle,
          ),
          child: IconButton(
            icon: const Icon(Icons.arrow_upward_rounded, color: Colors.white, size: 22),
            tooltip: 'Send Voice Note',
            onPressed: _sendVoiceRecording,
          ),
        ),
      ],
    );
  }

  // Modern Message Bubble (Text, Photos & Voice Notes)
  Widget _buildMessageBubble(MessageModel msg, bool isMe) {
    final isPlayingThis = _playingMessageId == msg.id;
    final hasPhoto = !msg.isVoiceNote && msg.mediaUrl != null && msg.mediaUrl!.isNotEmpty;
    final resolvedPhotoUrl = hasPhoto ? ApiEndpoints.resolveImageUrl(msg.mediaUrl!) : '';
    final showCaption = msg.content.isNotEmpty && msg.content != '[Photo]' && msg.content != '📷 Photo';

    return Align(
      alignment: isMe ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        margin: const EdgeInsets.symmetric(vertical: 5),
        padding: hasPhoto
            ? const EdgeInsets.all(6)
            : const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
        constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.78),
        decoration: BoxDecoration(
          gradient: isMe ? AppColors.coralGradient : null,
          color: isMe ? null : Colors.white,
          borderRadius: BorderRadius.only(
            topLeft: const Radius.circular(22),
            topRight: const Radius.circular(22),
            bottomLeft: Radius.circular(isMe ? 22 : 4),
            bottomRight: Radius.circular(isMe ? 4 : 22),
          ),
          border: isMe ? null : Border.all(color: AppColors.borderLight),
          boxShadow: [
            BoxShadow(
              color: Colors.black.withValues(alpha: 0.04),
              blurRadius: 10,
              offset: const Offset(0, 3),
            ),
          ],
        ),
        child: msg.isVoiceNote
            ? Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  // Play / Pause Circle
                  GestureDetector(
                    onTap: () => _togglePlayAudio(msg),
                    child: Container(
                      padding: const EdgeInsets.all(8),
                      decoration: BoxDecoration(
                        color: isMe ? Colors.white : AppColors.coralLight,
                        shape: BoxShape.circle,
                      ),
                      child: (isPlayingThis && _isLoadingAudio)
                          ? const SizedBox(
                              width: 22,
                              height: 22,
                              child: CircularProgressIndicator(strokeWidth: 2.2, color: AppColors.coral),
                            )
                          : Icon(
                              isPlayingThis ? Icons.pause_rounded : Icons.play_arrow_rounded,
                              color: AppColors.coral,
                              size: 22,
                            ),
                    ),
                  ),
                  const SizedBox(width: 10),

                  // Waveform Visualizer
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Row(
                        mainAxisSize: MainAxisSize.min,
                        children: List.generate(12, (index) {
                          final barHeights = [8.0, 16.0, 12.0, 20.0, 14.0, 18.0, 10.0, 15.0, 9.0, 17.0, 11.0, 6.0];
                          final barColor = isMe
                              ? (isPlayingThis && index % 2 == 0 ? Colors.white : Colors.white70)
                              : (isPlayingThis && index % 2 == 0 ? AppColors.coral : AppColors.textMuted);
                          return Container(
                            width: 3,
                            height: barHeights[index],
                            margin: const EdgeInsets.symmetric(horizontal: 1.5),
                            decoration: BoxDecoration(
                              color: barColor,
                              borderRadius: BorderRadius.circular(2),
                            ),
                          );
                        }),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        isPlayingThis
                            ? (_isLoadingAudio ? 'Loading...' : 'Playing...')
                            : msg.content.replaceAll('Voice Note', '').replaceAll('(', '').replaceAll(')', '').trim(),
                        style: TextStyle(
                          color: isMe ? Colors.white70 : AppColors.textSecondary,
                          fontSize: 11,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ],
                  ),
                ],
              )
            : hasPhoto
                ? Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      GestureDetector(
                        onTap: () {
                          if (msg.isBlurred) {
                            context.read<ChatProvider>().toggleBlur(msg.id);
                          } else {
                            _openFullScreenPhoto(resolvedPhotoUrl);
                          }
                        },
                        child: ClipRRect(
                          borderRadius: BorderRadius.circular(16),
                          child: Stack(
                            alignment: Alignment.center,
                            children: [
                              Image.network(
                                resolvedPhotoUrl,
                                width: 220,
                                height: 220,
                                fit: BoxFit.cover,
                                loadingBuilder: (_, child, progress) {
                                  if (progress == null) return child;
                                  return Container(
                                    width: 220,
                                    height: 220,
                                    color: Colors.black12,
                                    child: const Center(
                                      child: CircularProgressIndicator(color: AppColors.coral, strokeWidth: 2),
                                    ),
                                  );
                                },
                                errorBuilder: (_, __, ___) => Container(
                                  width: 220,
                                  height: 160,
                                  color: Colors.black12,
                                  child: const Column(
                                    mainAxisAlignment: MainAxisAlignment.center,
                                    children: [
                                      Icon(Icons.broken_image_rounded, color: Colors.white70, size: 34),
                                      SizedBox(height: 6),
                                      Text('Photo unavailable', style: TextStyle(fontSize: 11, color: Colors.white70)),
                                    ],
                                  ),
                                ),
                              ),
                              if (msg.isBlurred)
                                Positioned.fill(
                                  child: BackdropFilter(
                                    filter: ImageFilter.blur(sigmaX: 16, sigmaY: 16),
                                    child: Container(
                                      color: Colors.black.withValues(alpha: 0.35),
                                      child: const Column(
                                        mainAxisAlignment: MainAxisAlignment.center,
                                        children: [
                                          Icon(Icons.visibility_off_rounded, color: Colors.white, size: 30),
                                          SizedBox(height: 6),
                                          Text(
                                            'Tap to view photo',
                                            style: TextStyle(color: Colors.white, fontWeight: FontWeight.bold, fontSize: 12),
                                          ),
                                        ],
                                      ),
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ),
                      if (showCaption)
                        Padding(
                          padding: const EdgeInsets.fromLTRB(8, 8, 8, 4),
                          child: Text(
                            msg.content,
                            style: TextStyle(
                              color: isMe ? Colors.white : AppColors.textPrimary,
                              fontSize: 14.5,
                              height: 1.35,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                        ),
                    ],
                  )
                : Text(
                    msg.content,
                    style: TextStyle(
                      color: isMe ? Colors.white : AppColors.textPrimary,
                      fontSize: 15,
                      height: 1.35,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
      ),
    );
  }

  Widget _buildStartConversationView() {
    final photo = widget.match.otherUser.photos.isNotEmpty ? ApiEndpoints.resolveImageUrl(widget.match.otherUser.photos[0]) : '';

    return Center(
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Container(
            padding: const EdgeInsets.all(3.5),
            decoration: const BoxDecoration(
              shape: BoxShape.circle,
              gradient: AppColors.coralGradient,
            ),
            child: CircleAvatar(
              radius: 46,
              backgroundImage: photo.isNotEmpty ? NetworkImage(photo) : null,
              child: photo.isEmpty ? const Icon(Icons.person, color: Colors.grey, size: 40) : null,
            ),
          ),
          const SizedBox(height: 16),
          Text(
            'You matched with ${widget.match.otherUser.displayName}!',
            style: const TextStyle(
              fontWeight: FontWeight.w900,
              fontSize: 20,
              color: AppColors.textPrimary,
              letterSpacing: -0.4,
            ),
          ),
          const SizedBox(height: 6),
          const Text(
            'Send a voice note or say hi to get started ✨',
            style: TextStyle(color: AppColors.textSecondary, fontSize: 14),
          ),
        ],
      ),
    );
  }
}

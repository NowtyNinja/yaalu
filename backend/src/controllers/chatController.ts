import { Response } from 'express';
import { z } from 'zod';
import { db } from '../database/store';
import { sendSuccess, sendError } from '../utils/response';
import { AuthenticatedRequest } from '../middlewares/authMiddleware';
import { logger } from '../utils/logger';
import { broadcastNewMessage, broadcastTyping, sendUserNotification } from '../sockets/chatSocket';
import { BotService } from '../services/botService';

// Send Message Schema
export const sendMessageSchema = z.object({
  matchId: z.string().uuid(),
  content: z.string().min(1, 'Message cannot be empty').max(1000, 'Message maximum 1000 characters'),
  mediaUrl: z.string().min(1).optional(),
  isVoiceNote: z.boolean().optional().default(false),
  isBlurred: z.boolean().optional().default(false),
});

export class ChatController {
  // Get All Mutual Matches
  public static async getMatches(req: AuthenticatedRequest, res: Response): Promise<void> {
    const userId = req.user!.id;
    const matches = db.getUserMatches(userId);
    sendSuccess(res, matches, 'Matches retrieved');
  }

  // Get Messages for Match (Protected against IDOR)
  public static async getMessages(req: AuthenticatedRequest, res: Response): Promise<void> {
    const userId = req.user!.id;
    const { matchId } = req.params;

    try {
      const messages = db.getMessagesForMatch(matchId, userId);
      sendSuccess(res, messages, 'Messages retrieved');
    } catch (err: any) {
      if (err.message === 'FORBIDDEN_MATCH_ACCESS') {
        sendError(res, 'Access denied to this match conversation', 403, 'FORBIDDEN');
        return;
      }
      sendError(res, 'Match not found', 404);
    }
  }

  // Send Message
  public static async sendMessage(req: AuthenticatedRequest, res: Response): Promise<void> {
    const senderId = req.user!.id;
    const { matchId, content, mediaUrl, isVoiceNote, isBlurred } = req.body;

    try {
      const message = db.addMessage(matchId, senderId, content, mediaUrl, isVoiceNote, isBlurred);
      broadcastNewMessage(matchId, message, senderId);

      // Respond immediately to sender
      sendSuccess(res, message, 'Message sent', 201);

      // Notify counterpart via push notification queue + WebSocket
      const match = db.matches.get(matchId);
      if (match) {
        const receiverId = match.user1Id === senderId ? match.user2Id : match.user1Id;
        const senderProfile = db.getProfileByUserId(senderId);
        const msgPreview = isVoiceNote
          ? '🎤 Voice message'
          : mediaUrl && (!content || content === '[Photo]')
            ? '📸 Sent you a photo'
            : content;

        sendUserNotification(receiverId, {
          type: 'NEW_MESSAGE',
          matchId,
          senderName: senderProfile?.displayName || 'Someone',
          title: `${senderProfile?.displayName || 'Someone'} 💕`,
          preview: msgPreview,
          body: msgPreview,
        });

        const receiverUser = db.getUserById(receiverId);
        if (receiverUser?.isBot) {
          BotService.scheduleBotReply(matchId, receiverId, senderId, {
            content,
            mediaUrl,
            isVoiceNote,
          });
        } else if (db.demoUserIds.has(receiverId)) {
          setTimeout(() => {
            broadcastTyping(matchId, true);
          }, 600);

          setTimeout(() => {
            broadcastTyping(matchId, false);
            const replies = [
              'That sounds wonderful! 😊 How was your week so far?',
              'Totally agree with you! ✨ Are you free this weekend for coffee?',
              'Haha I love that! Sri Lankan weather has been crazy lately though ☀️',
              'Nice to hear that! What kind of places do you like around Colombo?',
              'That\'s so cool! Tell me more about your favorite hobbies 😊',
            ];
            const autoReply = replies[Math.floor(Math.random() * replies.length)];
            const replyMsg = db.addMessage(matchId, receiverId, autoReply);
            broadcastNewMessage(matchId, replyMsg);

            const demoProfile = db.getProfileByUserId(receiverId);
            sendUserNotification(senderId, {
              type: 'NEW_MESSAGE',
              matchId,
              senderName: demoProfile?.displayName || 'Match',
              title: `${demoProfile?.displayName || 'Match'} 💕`,
              preview: autoReply,
              body: autoReply,
            });
          }, 1800);
        }
      }
    } catch (err: any) {
      if (err.message === 'FORBIDDEN_MESSAGE_SEND') {
        sendError(res, 'You are not a participant in this conversation', 403, 'FORBIDDEN');
        return;
      }
      logger.error('Error sending message:', err);
      sendError(res, 'Failed to send message', 400);
    }
  }

  // Upload Voice Note Audio File
  public static async uploadVoice(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.file) {
      sendError(res, 'No audio file provided', 400);
      return;
    }

    const relativeUrl = `/uploads/audio/${req.file.filename}`;
    const fullUrl = `${req.protocol}://${req.get('host')}${relativeUrl}`;
    logger.info(`Voice note uploaded: [${req.file.filename}] (${req.file.size} bytes)`);

    sendSuccess(
      res,
      {
        audioUrl: relativeUrl,
        fullUrl,
        duration: req.body.duration || '0:05',
      },
      'Voice note uploaded successfully',
      201
    );
  }

  // Upload Chat Photo File
  public static async uploadPhoto(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.file) {
      sendError(res, 'No photo file provided', 400);
      return;
    }

    const relativeUrl = `/uploads/photos/${req.file.filename}`;
    const fullUrl = `${req.protocol}://${req.get('host')}${relativeUrl}`;
    logger.info(`Chat photo uploaded: [${req.file.filename}] (${req.file.size} bytes)`);

    sendSuccess(
      res,
      {
        photoUrl: relativeUrl,
        fullUrl,
      },
      'Chat photo uploaded successfully',
      201
    );
  }

  // Toggle Media Blur (Privacy Protection)
  public static async toggleBlur(req: AuthenticatedRequest, res: Response): Promise<void> {
    const userId = req.user!.id;
    const { messageId } = req.params;

    try {
      const updatedMessage = db.toggleMessageBlur(messageId, userId);
      sendSuccess(res, updatedMessage, 'Photo blur updated');
    } catch (err: any) {
      sendError(res, 'Unable to update media blur', 403);
    }
  }
}

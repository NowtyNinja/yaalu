import { db } from '../database/store';
import { BotChatConfig, Message, UserProfile } from '../models/types';
import { broadcastNewMessage, broadcastTyping, sendUserNotification } from '../sockets/chatSocket';
import { logger } from '../utils/logger';

const pendingTypingTimers = new Map<string, NodeJS.Timeout>();
const pendingReplyTimers = new Map<string, NodeJS.Timeout>();

function clearBotTimers(key: string): void {
  const t1 = pendingTypingTimers.get(key);
  if (t1) {
    clearTimeout(t1);
    pendingTypingTimers.delete(key);
  }
  const t2 = pendingReplyTimers.get(key);
  if (t2) {
    clearTimeout(t2);
    pendingReplyTimers.delete(key);
  }
}

function pickNonRepeating(candidates: string[], lastBotContent?: string): string {
  if (candidates.length === 0) return 'Hey! 😊';
  const filtered = lastBotContent
    ? candidates.filter((c) => c.trim() !== lastBotContent.trim())
    : candidates;
  const pool = filtered.length > 0 ? filtered : candidates;
  return pool[Math.floor(Math.random() * pool.length)];
}

function generateContextualReply(
  incoming: { content: string; mediaUrl?: string; isVoiceNote?: boolean },
  botProfile: UserProfile | undefined,
  botConfig: BotChatConfig,
  senderProfile: UserProfile | undefined,
  lastBotMessage?: string
): string {
  const userName = senderProfile?.displayName?.split(' ')[0] || '';
  const botDistrict = botProfile?.homeDistrict || botProfile?.location?.city || 'Colombo';
  const botInterest = botProfile?.interests?.[0] || 'coffee dates';
  const text = (incoming.content || '').trim().toLowerCase();

  // 1. Custom Reply List mode (strictly uses admin-defined replies if present)
  if (botConfig.replyMode === 'custom_list' && botConfig.customReplies.length > 0) {
    const raw = pickNonRepeating(botConfig.customReplies, lastBotMessage);
    return raw.replace(/\{name\}/gi, userName || 'there');
  }

  const isSinglish = botConfig.replyMode === 'smart_singlish';

  // 2. React to Voice Notes
  if (incoming.isVoiceNote) {
    const voiceReplies = isSinglish
      ? [
          'Anee oyaage voice eka harima lassanai! 🥰🎤 Thawa tikak katha karamu da?',
          'Just listened to your voice note! Voice eka harima sweet 😊✨',
          'Wow voice message ekak! 😊 Mama ahuwa, oyaa harima friendly wage 💕',
        ]
      : [
          'Just listened to your voice note — your voice sounds so warm and friendly! 😊🎤',
          'Loved hearing your voice! What are you up to right now? ✨',
          'Aww thanks for the voice note! Tell me more about your day 💕',
        ];
    return pickNonRepeating(voiceReplies, lastBotMessage);
  }

  // 3. React to Photo Messages
  if (incoming.mediaUrl && !incoming.isVoiceNote) {
    const photoReplies = isSinglish
      ? [
          'Ado harima lassanai ne photo eka! 😍📸 Koheda me?',
          'Aww nice photo!! ✨ Looking good 😊 Me koheda gaththe?',
          'Super photo ekak! 📸💕 Mata thawath photos tikak ewanna ko!',
        ]
      : [
          'Love this photo!! 😍📸 Where was this taken?',
          'Such a great picture! ✨ Thanks for sharing with me 😊',
          'Looking great! 💕 What were you up to there?',
        ];
    return pickNonRepeating(photoReplies, lastBotMessage);
  }

  // 4. Contextual Keyword Matching
  if (/^(hi+|hey+|hello+|halo+|hii+|gm|good morning|good night|gn|kohomada|kohomd|mk|moko)/i.test(text)) {
    const greetings = isSinglish
      ? [
          `Hey${userName ? ' ' + userName : ''}! 😊 Hondin innawa, oyaata kohomada? ✨`,
          `Hiii ${userName || 'cutie'} 💕 Mama dan free wela inne, mokada wenne?`,
          `Hey! Kohomada oyaage dawasa? 😊 Mehe ${botDistrict} paththe tikak busy ada.`,
        ]
      : [
          `Hey${userName ? ' ' + userName : ''}! 😊 Doing great today! How has your day been?`,
          `Hii ${userName || 'there'} 💕 So nice chatting with you! What are you up to?`,
          `Hello! ✨ Everything is going well here in ${botDistrict}. How about you?`,
        ];
    return pickNonRepeating(greetings, lastBotMessage);
  }

  if (/(koheda|where.*live|where.*from|city|district|area|inn[ae])/i.test(text)) {
    const locReplies = isSinglish
      ? [
          `Mama inne ${botDistrict} paththe 😊 Oyaa koheda inne?`,
          `Danata ${botDistrict} wala inne ✨ Oyaa laga patha da?`,
        ]
      : [
          `I'm based in ${botDistrict} 😊 Where are you located?`,
          `Right now I live around ${botDistrict} ✨ Are you nearby?`,
        ];
    return pickNonRepeating(locReplies, lastBotMessage);
  }

  if (/(coffee|meet|date|hangout|drink|dinner|lunch|free|weekend|hambemu)/i.test(text)) {
    const dateReplies = isSinglish
      ? [
          `Ooh coffee date ekak maru ne! ☕✨ Oyaa weekend eketh free da?`,
          `Sure! Mulin tikak chat karala hondata aduna gamu, ita passe meet wemu 😊💕`,
          `Haha I love ${botInterest} too! Coffee ekakata yanna puluwan lagadi ☕😊`,
        ]
      : [
          `A coffee date sounds lovely! ☕✨ Are you usually free on weekends?`,
          `Let's get to know each other a bit more here first, then definitely plan a meetup! 💕`,
          `Would love that! I'm always up for good coffee and great conversations 😊`,
        ];
    return pickNonRepeating(dateReplies, lastBotMessage);
  }

  if (/(whatsapp|insta|ig|snap|number|call|phone)/i.test(text)) {
    const contactReplies = isSinglish
      ? [
          `Apita thawa tikak Yaalu eke chat karamu ko mulin 😉 Ita passe number denna balamu 💕`,
          `Haha ikman wadi nadda? 😊 Thawa tikak katha karala balamu ne ✨`,
        ]
      : [
          `Let's chat a little more here on Yaalu first! 😊 Once we vibe, we can exchange socials 💕`,
          `Taking it one step at a time 😉 Tell me something fun about yourself first!`,
        ];
    return pickNonRepeating(contactReplies, lastBotMessage);
  }

  if (/(lassanai|cute|pretty|beautiful|hot|sexy|gorgeous|nice|sweet|love)/i.test(text)) {
    const complimentReplies = isSinglish
      ? [
          `Anee thank you so much! 🥰 Oyaath harima sweet kenek wage 💕`,
          `Aww you made me smile! 😊✨ Thank you!`,
        ]
      : [
          `Aww thank you so much! 🥰 You just made me smile 💕`,
          `That's so sweet of you to say! ✨ You seem really lovely too 😊`,
        ];
    return pickNonRepeating(complimentReplies, lastBotMessage);
  }

  // 5. Fallback to custom replies if provided, or rich conversational defaults
  if (botConfig.customReplies && botConfig.customReplies.length > 0) {
    const pool = isSinglish
      ? botConfig.customReplies
      : [
          `That sounds awesome! ✨ I'm really into ${botInterest} lately. What do you enjoy doing on weekends?`,
          `Haha totally agree with you! 😊 Tell me more about yourself ${userName || ''}!`,
          `Love that vibe! 💕 What kind of music or places around ${botDistrict} do you like?`,
          `So true! ✨ Have you been on any fun trips recently?`,
          ...botConfig.customReplies,
        ];
    return pickNonRepeating(pool, lastBotMessage).replace(/\{name\}/gi, userName || 'there');
  }

  const defaults = isSinglish
    ? [
        `Eka maru ne! 😊 Mama godak asai ${botInterest} walata. Oyaage hobbies monawada?`,
        `Haha hariyatama hari! ✨ Weekend eke mokada karanne oyaa?`,
        `Oyaath ekka katha karaddi harima fun 😊 ${botDistrict} paththata awith thiyenawada?`,
        `That's so cool! 💕 Mata thawa wistara kiyanna ko oyaa gana 😊`,
      ]
    : [
        `That's really cool! 😊 I'm super into ${botInterest}. What are your favorite hobbies?`,
        `Haha love that! ✨ What do you usually get up to on weekends?`,
        `Talking with you is so refreshing 💕 Have you visited ${botDistrict} recently?`,
        `Tell me more! 😊 What's something you're passionate about?`,
      ];

  return pickNonRepeating(defaults, lastBotMessage);
}

export class BotService {
  /**
   * Sends a delayed automatic greeting when a user matches with a female bot account.
   */
  public static scheduleBotGreeting(matchId: string, botUserId: string, targetUserId: string): void {
    const botUser = db.getUserById(botUserId);
    if (!botUser?.isBot || !botUser.botConfig?.enabled || !botUser.botConfig.autoGreetingEnabled) {
      return;
    }

    const config = botUser.botConfig;
    const targetProfile = db.getProfileByUserId(targetUserId);
    const botProfile = db.getProfileByUserId(botUserId);
    const targetName = targetProfile?.displayName?.split(' ')[0] || 'there';

    const greetingTemplate =
      config.autoGreetingMessage?.trim() ||
      `Hey {name}! 😊 So happy we matched on Yaalu! Kohomada oyaata?`;
    const greetingText = greetingTemplate.replace(/\{name\}/gi, targetName);

    const delay = Math.max(800, Math.min(20000, Number(config.replyDelayMs) || 2000));
    const timerKey = `greet:${matchId}:${botUserId}`;
    clearBotTimers(timerKey);

    const t1 = setTimeout(() => {
      broadcastTyping(matchId, true);
    }, Math.floor(delay * 0.3));

    const t2 = setTimeout(() => {
      pendingTypingTimers.delete(timerKey);
      pendingReplyTimers.delete(timerKey);
      broadcastTyping(matchId, false);

      try {
        // Skip if messages already exist in this match
        const existing = db.messages.filter((m) => m.matchId === matchId && m.senderId === botUserId);
        if (existing.length > 0) return;

        const msg = db.addMessage(matchId, botUserId, greetingText);
        broadcastNewMessage(matchId, msg);

        sendUserNotification(targetUserId, {
          type: 'NEW_MESSAGE',
          matchId,
          senderName: botProfile?.displayName || 'Match',
          title: `${botProfile?.displayName || 'Match'} 💕`,
          preview: greetingText,
          body: greetingText,
        });
      } catch (err: any) {
        logger.error('Bot greeting dispatch failed:', err?.message || err);
      }
    }, delay);

    pendingTypingTimers.set(timerKey, t1);
    pendingReplyTimers.set(timerKey, t2);
  }

  /**
   * Schedules an automatic contextual bot reply when a user messages a bot.
   */
  public static scheduleBotReply(
    matchId: string,
    botUserId: string,
    targetUserId: string,
    incoming: { content: string; mediaUrl?: string; isVoiceNote?: boolean }
  ): void {
    const botUser = db.getUserById(botUserId);
    if (!botUser?.isBot || !botUser.botConfig?.enabled || !botUser.botConfig.autoReplyEnabled) {
      return;
    }

    const config = botUser.botConfig;
    const delay = Math.max(500, Math.min(25000, Number(config.replyDelayMs) || 1800));
    const timerKey = `reply:${matchId}:${botUserId}`;
    clearBotTimers(timerKey);

    const t1 = setTimeout(() => {
      broadcastTyping(matchId, true);
    }, Math.floor(delay * 0.35));

    const t2 = setTimeout(() => {
      pendingTypingTimers.delete(timerKey);
      pendingReplyTimers.delete(timerKey);
      broadcastTyping(matchId, false);

      try {
        // Re-check config right before sending in case admin turned off auto-reply
        const freshBot = db.getUserById(botUserId);
        if (!freshBot?.isBot || !freshBot.botConfig?.enabled || !freshBot.botConfig.autoReplyEnabled) {
          return;
        }

        const botProfile = db.getProfileByUserId(botUserId);
        const senderProfile = db.getProfileByUserId(targetUserId);
        const botHistory = db.messages.filter((m) => m.matchId === matchId && m.senderId === botUserId);
        const lastBotMessage = botHistory.length > 0 ? botHistory[botHistory.length - 1].content : undefined;

        const replyText = generateContextualReply(
          incoming,
          botProfile,
          freshBot.botConfig,
          senderProfile,
          lastBotMessage
        );

        const replyMsg = db.addMessage(matchId, botUserId, replyText);
        broadcastNewMessage(matchId, replyMsg);

        sendUserNotification(targetUserId, {
          type: 'NEW_MESSAGE',
          matchId,
          senderName: botProfile?.displayName || 'Match',
          title: `${botProfile?.displayName || 'Match'} 💕`,
          preview: replyText,
          body: replyText,
        });
      } catch (err: any) {
        logger.error('Bot auto-reply failed:', err?.message || err);
      }
    }, delay);

    pendingTypingTimers.set(timerKey, t1);
    pendingReplyTimers.set(timerKey, t2);
  }

  /**
   * Sends an immediate manual message on behalf of a bot from the Admin Panel.
   */
  public static sendManualBotMessage(
    matchId: string,
    botUserId: string,
    content: string,
    mediaUrl?: string
  ): Message {
    clearBotTimers(`reply:${matchId}:${botUserId}`);
    const botProfile = db.getProfileByUserId(botUserId);
    const match = db.matches.get(matchId);
    if (!match) {
      throw new Error('Match not found');
    }
    const targetUserId = match.user1Id === botUserId ? match.user2Id : match.user1Id;

    const msg = db.addMessage(matchId, botUserId, content, mediaUrl, false, false);
    broadcastNewMessage(matchId, msg);

    sendUserNotification(targetUserId, {
      type: 'NEW_MESSAGE',
      matchId,
      senderName: botProfile?.displayName || 'Match',
      title: `${botProfile?.displayName || 'Match'} 💕`,
      preview: mediaUrl && (!content || content === '[Photo]') ? '📸 Sent you a photo' : content,
      body: mediaUrl && (!content || content === '[Photo]') ? '📸 Sent you a photo' : content,
    });

    return msg;
  }
}

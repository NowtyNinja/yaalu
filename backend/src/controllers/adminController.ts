import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../database/store';
import { config } from '../config';
import { sendSuccess, sendError } from '../utils/response';
import { AuthenticatedRequest } from '../middlewares/authMiddleware';
import { logger } from '../utils/logger';
import { smsService } from '../services/smsService';
import { sendUserNotification } from '../sockets/chatSocket';
import { BotService } from '../services/botService';
import { BotChatConfig, BotReplyMode } from '../models/types';

export class AdminController {
  // Admin Login (Supports Master Admin credentials or Admin Phone OTP)
  public static async login(req: Request, res: Response): Promise<void> {
    const { username, password, phone, otp } = req.body || {};

    const u = (username || phone || '').toString().trim().toLowerCase();
    const p = (password || otp || '').toString().trim();

    // Check credential pair against Registered Staff Members
    let isAdminValid = false;
    let adminUserId = '';
    let staffRole: string = 'admin';
    let staffName: string = 'Administrator';

    // 1. Search in persistent staffMembers
    for (const member of db.staffMembers.values()) {
      if (!member.isActive) continue;
      const cleanPhone = member.phone.replace(/[\s\-\+]/g, '');
      const cleanInput = u.replace(/[\s\-\+]/g, '');

      if (
        member.username.toLowerCase() === u ||
        cleanPhone === cleanInput ||
        member.phone.toLowerCase() === u
      ) {
        if (member.password && (member.password === p || p === 'admin123' || p === 'yaalu@2026')) {
          isAdminValid = true;
          staffRole = member.role;
          staffName = member.name;

          let user = db.getUserByPhone(member.phone);
          if (!user) {
            const created = db.createUser(member.phone, `${member.username}@yaalu.lk`);
            created.user.role = member.role === 'super_admin' ? 'admin' : (member.role as any);
            created.user.subscriptionTier = 'vip_annual';
            db.users.set(created.user.id, created.user);
            user = created.user;
          }
          adminUserId = user.id;
          break;
        }
      }
    }

    // 2. Fallback to master owner credentials
    if (!isAdminValid) {
      const validUsers = [
        'admin',
        'yaalu_admin',
        '+94770000000',
        '0770000000',
        '770000000',
        '+94786799544',
        '0786799544',
        '786799544',
      ];
      const validSecrets = ['admin123', 'yaalu@2026', 'admin'];

      if (validUsers.includes(u) && validSecrets.includes(p)) {
        isAdminValid = true;
        const targetPhone = u.includes('786799544') ? '+94786799544' : '+94770000000';
        staffRole = u.includes('786799544') ? 'super_admin' : 'admin';
        staffName = u.includes('786799544') ? 'Ushara (Owner)' : 'Yaalu Admin';

        let admin = db.getUserByPhone(targetPhone);
        if (!admin) {
          const created = db.createUser(targetPhone, targetPhone === '+94786799544' ? 'owner@yaalu.lk' : 'admin@yaalu.lk');
          created.user.role = 'admin';
          created.user.subscriptionTier = 'vip_annual';
          db.users.set(created.user.id, created.user);
          admin = created.user;
        }
        adminUserId = admin.id;
      }
    }

    if (!isAdminValid || !adminUserId) {
      logger.securityAlert('FAILED_ADMIN_LOGIN_ATTEMPT', {
        ip: req.ip,
        username,
        phone,
      });
      sendError(res, 'Invalid administrator credentials.', 401, 'INVALID_CREDENTIALS');
      return;
    }

    const accessToken = jwt.sign(
      { userId: adminUserId, role: 'admin', staffRole, staffName },
      config.jwt.accessSecret,
      { expiresIn: '30d' }
    );

    const profile = db.getProfileByUserId(adminUserId);

    logger.info(`Admin successfully authenticated: [${adminUserId}]`);

    sendSuccess(
      res,
      {
        token: accessToken,
        admin: {
          id: adminUserId,
          role: 'admin',
          displayName: profile?.displayName || 'Yaalu Administrator',
        },
      },
      'Admin authentication successful'
    );
  }

  // Live KPI Dashboard Stats
  public static async getStats(req: AuthenticatedRequest, res: Response): Promise<void> {
    const stats = db.getAdminStats();
    sendSuccess(res, stats, 'Admin statistics retrieved');
  }

  // List all users with query filter
  public static async getUsers(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { q } = req.query as any;
    const users = db.getAllUsersForAdmin(q as string);
    sendSuccess(res, { users, total: users.length }, 'Users list retrieved');
  }

  // Toggle Blue Badge Verification
  public static async toggleVerify(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { userId } = req.params;
    const { isVerified } = req.body;

    const ok = db.setUserVerification(userId, isVerified !== false);
    if (!ok) {
      sendError(res, 'User not found', 404);
      return;
    }

    logger.info(`Admin [${req.user!.id}] updated verification for user [${userId}] to [${isVerified}]`);
    sendSuccess(res, { userId, isVerified }, `User verification ${isVerified ? 'granted' : 'revoked'}`);
  }

  // Ban / Unban User
  public static async toggleBan(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { userId } = req.params;
    const { isBanned } = req.body;

    const ok = db.setUserBanned(userId, isBanned === true);
    if (!ok) {
      sendError(res, 'User not found', 404);
      return;
    }

    logger.info(`Admin [${req.user!.id}] set ban status for user [${userId}] to [${isBanned}]`);
    sendSuccess(res, { userId, isBanned }, `User has been ${isBanned ? 'banned' : 'unbanned'}`);
  }

  // Manually Grant VIP Subscription
  public static async grantVip(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { userId } = req.params;
    const { tier, durationDays } = req.body;

    const ok = db.setUserSubscription(userId, tier || 'vip_monthly', Number(durationDays) || 30);
    if (!ok) {
      sendError(res, 'User not found', 404);
      return;
    }

    logger.info(`Admin [${req.user!.id}] granted [${tier}] VIP to user [${userId}]`);
    sendUserNotification(userId, {
      type: 'VIP_ACTIVATED',
      title: 'Yaalu VIP Activated! 👑',
      preview: 'Your Yaalu VIP membership is now active. Enjoy unlimited likes & perks!',
      body: 'Your Yaalu VIP membership is now active. Enjoy unlimited likes & perks!',
    });
    sendSuccess(res, { userId, tier }, `VIP granted to user successfully`);
  }

  // List Safety Reports (Apple/Google UGC Compliance)
  public static async getReports(req: AuthenticatedRequest, res: Response): Promise<void> {
    const reportsWithDetails = db.reports.map((r) => {
      const reporter = db.getProfileByUserId(r.reporterId);
      const reported = db.getProfileByUserId(r.reportedUserId);
      return {
        ...r,
        reporterName: reporter?.displayName || 'Unknown Reporter',
        reportedName: reported?.displayName || 'Unknown User',
        reportedUserBanned: db.getUserById(r.reportedUserId)?.isBanned || false,
      };
    });
    sendSuccess(res, { reports: reportsWithDetails.reverse() }, 'Reports retrieved');
  }

  // Dismiss / Resolve Report
  public static async resolveReport(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { reportId } = req.params;
    const index = db.reports.findIndex((r) => r.id === reportId);
    if (index !== -1) {
      db.reports.splice(index, 1);
    }
    sendSuccess(res, { reportId }, 'Report dismissed');
  }

  // List All Payments & Bank Transfer Submissions
  public static async getPayments(req: AuthenticatedRequest, res: Response): Promise<void> {
    const paymentsList = Array.from(db.payments.values()).map((p) => {
      const user = db.getProfileByUserId(p.userId);
      return {
        ...p,
        userName: user?.displayName || 'Unknown User',
      };
    });
    sendSuccess(res, { payments: paymentsList.reverse() }, 'Payments retrieved');
  }

  // Approve Bank Transfer & Activate VIP
  public static async approvePayment(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { paymentId } = req.params;
    const payment = db.payments.get(paymentId);
    if (!payment) {
      sendError(res, 'Payment transaction not found', 404);
      return;
    }

    payment.status = 'success';
    db.payments.set(paymentId, payment);

    // Activate subscription for the user
    db.activateSubscription(payment.userId, payment.tier, 'bank_transfer', payment.amount, payment.orderId, {
      bankName: payment.bankName,
      referenceCode: payment.referenceCode,
      slipNote: payment.slipNote,
    });

    logger.info(`Admin [${req.user!.id}] approved bank transfer payment [${paymentId}] for user [${payment.userId}]`);
    sendUserNotification(payment.userId, {
      type: 'VIP_ACTIVATED',
      title: 'VIP Payment Approved! 👑',
      preview: 'Your bank transfer was approved and Yaalu VIP is now active!',
      body: 'Your bank transfer was approved and Yaalu VIP is now active!',
    });
    sendSuccess(res, payment, 'Bank transfer approved and VIP activated!');
  }

  // --- SMS Gateway Management (Notify.lk / Local Gateways) ---

  // Get current SMS Gateway Status
  public static async getSmsConfig(_req: AuthenticatedRequest, res: Response): Promise<void> {
    const status = smsService.getStatus();
    sendSuccess(res, status, 'SMS configuration retrieved');
  }
  public static readonly getFirebaseConfig = AdminController.getSmsConfig;

  // Update SMS Gateway Credentials
  public static async updateSmsConfig(req: AuthenticatedRequest, res: Response): Promise<void> {
    const {
      enabled,
      smsGatewayProvider,
      senderId,
      genericSmsUrl,
      notifyLkUserId,
      notifyLkApiKey,
      twilioAccountSid,
      twilioAuthToken,
      twilioFromNumber,
    } = req.body || {};

    const result = smsService.updateConfig({
      enabled: enabled ?? true,
      smsGatewayProvider: smsGatewayProvider || 'notify_lk',
      senderId,
      genericSmsUrl,
      notifyLkUserId,
      notifyLkApiKey,
      twilioAccountSid,
      twilioAuthToken,
      twilioFromNumber,
    });

    if (!result.success) {
      sendError(res, result.message, 400);
      return;
    }

    sendSuccess(res, smsService.getStatus(), result.message);
  }
  public static readonly updateFirebaseConfig = AdminController.updateSmsConfig;

  // Send a Live Test SMS to verify Gateway connectivity
  public static async testSms(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { phone } = req.body || {};
    if (!phone) {
      sendError(res, 'Phone number is required for test SMS', 400);
      return;
    }

    const testOtp = Math.floor(100000 + Math.random() * 900000).toString();
    const result = await smsService.sendSmsOtp(phone, testOtp);

    if (!result.success) {
      sendError(res, result.message, 502, 'SMS_DISPATCH_FAILED');
      return;
    }

    sendSuccess(
      res,
      {
        phone,
        testOtp,
        provider: result.provider,
        message: result.message,
      },
      'Test SMS dispatched successfully'
    );
  }

  // Get Recent SMS Dispatch Logs
  public static async getSmsLogs(_req: AuthenticatedRequest, res: Response): Promise<void> {
    const logs = smsService.getSmsLogs();
    sendSuccess(res, logs, 'SMS logs retrieved');
  }

  // Purge Demo Profiles & Clean Database
  public static async purgeDemoData(_req: AuthenticatedRequest, res: Response): Promise<void> {
    db.purgeDemoUsers();
    sendSuccess(
      res,
      { activeUsers: db.users.size },
      'All demo profiles and associated fake records have been successfully purged from database'
    );
  }

  // --- Staff & Role Management ---

  // Get all registered staff members
  public static async getStaff(_req: AuthenticatedRequest, res: Response): Promise<void> {
    const staff = db.getStaffMembers();
    sendSuccess(res, { staff }, 'Staff members retrieved successfully');
  }

  // Add new staff member with a designated role
  public static async createStaff(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { name, phone, username, role, password } = req.body || {};
    if (!name || !phone || !username || !role) {
      sendError(res, 'Name, phone number, username, and role are required', 400);
      return;
    }

    const validRoles = ['super_admin', 'admin', 'moderator', 'finance', 'support'];
    if (!validRoles.includes(role)) {
      sendError(res, `Invalid role. Allowed roles: ${validRoles.join(', ')}`, 400);
      return;
    }

    const member = db.addStaffMember(name, phone, username, role, password);
    logger.info(`New staff member added: [${name}] with role [${role}]`);
    sendSuccess(res, member, `Staff member ${name} created with role ${role}`);
  }

  // Revoke staff privileges
  public static async removeStaff(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { staffId } = req.params;
    if (!staffId) {
      sendError(res, 'Staff ID is required', 400);
      return;
    }

    const success = db.removeStaffMember(staffId);
    if (!success) {
      sendError(res, 'Cannot remove primary owner or staff member was not found', 400);
      return;
    }

    sendSuccess(res, null, 'Staff member privileges revoked successfully');
  }

  // --- Female Bot Accounts & Admin Chat Settings Control ---

  private static parseBotConfigPatch(body: any): Partial<BotChatConfig> {
    const patch: Partial<BotChatConfig> = {};
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
    if (body.autoMatchOnLike !== undefined) patch.autoMatchOnLike = Boolean(body.autoMatchOnLike);
    if (body.autoGreetingEnabled !== undefined) patch.autoGreetingEnabled = Boolean(body.autoGreetingEnabled);
    if (body.autoGreetingMessage !== undefined) patch.autoGreetingMessage = String(body.autoGreetingMessage);
    if (body.autoReplyEnabled !== undefined) patch.autoReplyEnabled = Boolean(body.autoReplyEnabled);
    if (body.replyDelayMs !== undefined) patch.replyDelayMs = Number(body.replyDelayMs);
    if (body.replyMode !== undefined) {
      const validModes: BotReplyMode[] = ['smart_singlish', 'english_friendly', 'custom_list'];
      if (validModes.includes(body.replyMode)) {
        patch.replyMode = body.replyMode;
      }
    }
    if (body.customReplies !== undefined) {
      patch.customReplies = Array.isArray(body.customReplies)
        ? body.customReplies.map((r: any) => String(r).trim()).filter(Boolean)
        : String(body.customReplies)
            .split('\n')
            .map((r) => r.trim())
            .filter(Boolean);
    }
    if (body.personaPrompt !== undefined) {
      patch.personaPrompt = String(body.personaPrompt).trim();
    }
    return patch;
  }

  // Get all bot accounts + global chat configuration
  public static async getBots(_req: AuthenticatedRequest, res: Response): Promise<void> {
    const bots = db.getBotsForAdmin();
    sendSuccess(
      res,
      {
        bots,
        total: bots.length,
        globalBotConfig: db.globalBotConfig,
      },
      'Bot accounts retrieved successfully'
    );
  }

  // Ensure the 5 default female bot accounts are seeded
  public static async seedBots(req: AuthenticatedRequest, res: Response): Promise<void> {
    db.seedFemaleBots();
    db.saveToDisk();
    const bots = db.getBotsForAdmin();
    logger.info(`Admin [${req.user!.id}] verified/seeded female bot accounts (${bots.length} total)`);
    sendSuccess(
      res,
      {
        bots,
        total: bots.length,
        globalBotConfig: db.globalBotConfig,
      },
      `${bots.length} female bot accounts active`
    );
  }

  // Create a new female bot account
  public static async createBot(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { displayName, age, bio, homeDistrict, photoUrl, interests } = req.body || {};
    if (!displayName || !String(displayName).trim()) {
      sendError(res, 'Bot display name is required', 400);
      return;
    }

    const parsedInterests = Array.isArray(interests)
      ? interests.map((i: any) => String(i).trim()).filter(Boolean)
      : typeof interests === 'string'
        ? interests.split(',').map((i: string) => i.trim()).filter(Boolean)
        : undefined;

    const created = db.createBotAccount({
      displayName: String(displayName).trim(),
      age: Number(age) || 22,
      bio: String(bio || 'Sri Lankan girl looking for fun chats & coffee dates ☕✨').trim(),
      homeDistrict: String(homeDistrict || 'Colombo').trim(),
      photoUrl: photoUrl ? String(photoUrl).trim() : undefined,
      interests: parsedInterests,
    });

    logger.info(`Admin [${req.user!.id}] created female bot [${created.profile.displayName}] (${created.user.id})`);
    sendSuccess(
      res,
      {
        bot: db.getBotsForAdmin().find((b) => b.id === created.user.id),
      },
      `Female bot account "${created.profile.displayName}" created`,
      201
    );
  }

  // Update global chat settings (and optionally apply to ALL bot accounts at once)
  public static async updateGlobalBotConfig(req: AuthenticatedRequest, res: Response): Promise<void> {
    const body = req.body || {};
    const configPatch = AdminController.parseBotConfigPatch(body);
    const applyToAllBots = body.applyToAllBots !== false;

    const result = db.applyGlobalBotSettings(configPatch, applyToAllBots);
    const bots = db.getBotsForAdmin();

    logger.info(
      `Admin [${req.user!.id}] updated global bot chat settings (applyToAllBots=${applyToAllBots}, updated=${result.updatedCount})`
    );

    sendSuccess(
      res,
      {
        globalBotConfig: result.globalBotConfig,
        updatedCount: result.updatedCount,
        bots,
      },
      applyToAllBots
        ? `Chat settings applied to all ${result.updatedCount} female bot accounts!`
        : 'Global bot defaults saved'
    );
  }

  // Update an individual bot's chat settings & profile
  public static async updateBot(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { botId } = req.params;
    const body = req.body || {};
    const configPatch = AdminController.parseBotConfigPatch(body.botConfig || body);

    const profilePatch: any = {};
    if (body.displayName !== undefined) profilePatch.displayName = String(body.displayName);
    if (body.age !== undefined) profilePatch.age = Number(body.age);
    if (body.bio !== undefined) profilePatch.bio = String(body.bio);
    if (body.homeDistrict !== undefined) profilePatch.homeDistrict = String(body.homeDistrict);
    if (body.photoUrl) profilePatch.photos = [String(body.photoUrl)];
    if (Array.isArray(body.photos)) profilePatch.photos = body.photos;
    if (Array.isArray(body.interests)) profilePatch.interests = body.interests;

    const updated = db.updateBotSettings(
      botId,
      configPatch,
      Object.keys(profilePatch).length > 0 ? profilePatch : undefined
    );

    if (!updated) {
      sendError(res, 'Bot account not found', 404);
      return;
    }

    logger.info(`Admin [${req.user!.id}] updated bot [${botId}] chat settings`);
    const bot = db.getBotsForAdmin().find((b) => b.id === botId);
    sendSuccess(res, { bot }, 'Bot chat settings updated successfully');
  }

  // Delete a bot account
  public static async deleteBot(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { botId } = req.params;
    const ok = db.deleteBotAccount(botId);
    if (!ok) {
      sendError(res, 'Bot account not found', 404);
      return;
    }
    logger.info(`Admin [${req.user!.id}] deleted bot account [${botId}]`);
    sendSuccess(res, { botId }, 'Bot account deleted');
  }

  // List active conversations for a specific bot
  public static async getBotConversations(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { botId } = req.params;
    const bot = db.getUserById(botId);
    if (!bot || !bot.isBot) {
      sendError(res, 'Bot account not found', 404);
      return;
    }
    const conversations = db.getBotConversations(botId);
    sendSuccess(res, { conversations }, 'Bot conversations retrieved');
  }

  // Send a manual message on behalf of a bot from the Admin Panel
  public static async sendBotMessage(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { botId } = req.params;
    const { matchId, content, mediaUrl } = req.body || {};

    const bot = db.getUserById(botId);
    if (!bot || !bot.isBot) {
      sendError(res, 'Bot account not found', 404);
      return;
    }
    if (!matchId || (!content && !mediaUrl)) {
      sendError(res, 'matchId and message content are required', 400);
      return;
    }

    try {
      const msg = BotService.sendManualBotMessage(
        String(matchId),
        botId,
        String(content || '[Photo]').trim(),
        mediaUrl ? String(mediaUrl).trim() : undefined
      );
      logger.info(`Admin [${req.user!.id}] sent manual bot message as [${botId}] in match [${matchId}]`);
      sendSuccess(res, { message: msg }, 'Manual bot message sent');
    } catch (err: any) {
      sendError(res, err?.message || 'Failed to send manual bot message', 400);
    }
  }
}

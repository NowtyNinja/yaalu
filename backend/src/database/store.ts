import { v4 as uuidv4 } from 'uuid';
import {
  User,
  UserProfile,
  Swipe,
  Match,
  Message,
  Report,
  PaymentTransaction,
  DateRating,
  SwipeAction,
  SubscriptionTier,
  StaffMember,
  PublicStaffMember,
  StaffRole,
  UserNotification,
  BotChatConfig,
  BotReplyMode,
} from '../models/types';
import { calculateDistanceKm } from '../utils/geo';
import { logger } from '../utils/logger';
import { cloudDb, CloudStorageStatus } from './cloudDb';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// Hybrid In-Memory Data Store with Auto-Sync Disk Persistence & Zero-Injection Architecture
// Ready for PostgreSQL/MongoDB persistence via Prisma/Mongoose interfaces

class DataStore {
  public users: Map<string, User> = new Map();
  public profiles: Map<string, UserProfile> = new Map(); // Keyed by userId
  public swipes: Swipe[] = []; // In production: Redis SET + Postgres swipe table
  public matches: Map<string, Match> = new Map();
  public messages: Message[] = [];
  public reports: Report[] = [];
  public payments: Map<string, PaymentTransaction> = new Map();
  public dateRatings: DateRating[] = [];
  public activeRefreshTokens: Set<string> = new Set();
  public demoUserIds: Set<string> = new Set();
  public staffMembers: Map<string, StaffMember> = new Map();
  public pendingNotifications: Map<string, UserNotification[]> = new Map();
  public globalBotConfig: BotChatConfig = {
    enabled: true,
    autoMatchOnLike: true,
    autoGreetingEnabled: true,
    autoGreetingMessage: 'Hey {name}! 😊 So happy we matched on Yaalu! Kohomada oyaata?',
    autoReplyEnabled: true,
    replyDelayMs: 1800,
    replyMode: 'smart_singlish',
    customReplies: [
      'Haha that sounds awesome! 😊 Tell me more about your day!',
      'Totally agree with you! ✨ Weekend eke monawada karanne?',
      'Anee harima sweet! 💕 Coffee ekakata meet wemu da lagadi?',
      'Love that vibe! 😍 What kind of music or movies do you like?',
      'Colombo paththe innawa nam kiyanna ko! ☕✨',
    ],
    personaPrompt: 'Warm, playful Sri Lankan girl looking for fun chats and coffee dates.',
  };
  public appDownloadStats: {
    total: number;
    arm64: number;
    arm32: number;
    lastDownloadedAt: string | null;
  } = {
    total: 0,
    arm64: 0,
    arm32: 0,
    lastDownloadedAt: null,
  };

  private dataFilePath = path.join(__dirname, '../../data/store.json');
  private saveTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.initPersistence();
  }

  private applySnapshot(parsed: any): void {
    if (!parsed || typeof parsed !== 'object') return;
    if (parsed.users && Array.isArray(parsed.users)) {
      this.users = new Map();
      for (const [key, user] of parsed.users) {
        if (!user || typeof user !== 'object') continue;
        // Heal any legacy mapKey !== user.id mismatches caused by prior session restoration
        const fixedUser = user.id !== key ? { ...user, id: key } : user;
        this.users.set(key, fixedUser);
      }
    }
    if (parsed.profiles && Array.isArray(parsed.profiles)) {
      this.profiles = new Map();
      for (const [key, profile] of parsed.profiles) {
        if (!profile || typeof profile !== 'object') continue;
        // Heal any legacy mapKey !== profile.userId mismatches
        const fixedProfile = profile.userId !== key ? { ...profile, userId: key } : profile;
        this.profiles.set(key, fixedProfile);
      }
    }
    if (parsed.matches && Array.isArray(parsed.matches)) {
      this.matches = new Map(parsed.matches);
    }
    if (parsed.payments && Array.isArray(parsed.payments)) {
      this.payments = new Map(parsed.payments);
    }
    if (Array.isArray(parsed.swipes)) {
      this.swipes = parsed.swipes;
    }
    if (Array.isArray(parsed.messages)) {
      this.messages = parsed.messages;
    }
    if (Array.isArray(parsed.reports)) {
      this.reports = parsed.reports;
    }
    if (Array.isArray(parsed.dateRatings)) {
      this.dateRatings = parsed.dateRatings;
    }
    if (Array.isArray(parsed.demoUserIds)) {
      this.demoUserIds = new Set(parsed.demoUserIds);
    }
    if (parsed.staffMembers && Array.isArray(parsed.staffMembers)) {
      this.staffMembers = new Map(parsed.staffMembers);
    }
    if (parsed.pendingNotifications && Array.isArray(parsed.pendingNotifications)) {
      this.pendingNotifications = new Map(parsed.pendingNotifications);
    }
    if (parsed.globalBotConfig && typeof parsed.globalBotConfig === 'object') {
      this.globalBotConfig = { ...this.globalBotConfig, ...parsed.globalBotConfig };
    }
    if (parsed.appDownloadStats && typeof parsed.appDownloadStats === 'object') {
      this.appDownloadStats = {
        total: Number(parsed.appDownloadStats.total) || 0,
        arm64: Number(parsed.appDownloadStats.arm64) || 0,
        arm32: Number(parsed.appDownloadStats.arm32) || 0,
        lastDownloadedAt:
          typeof parsed.appDownloadStats.lastDownloadedAt === 'string'
            ? parsed.appDownloadStats.lastDownloadedAt
            : null,
      };
    }
  }

  private buildSnapshot(): Record<string, any> {
    return {
      users: Array.from(this.users.entries()),
      profiles: Array.from(this.profiles.entries()),
      matches: Array.from(this.matches.entries()),
      payments: Array.from(this.payments.entries()),
      swipes: this.swipes,
      messages: this.messages,
      reports: this.reports,
      dateRatings: this.dateRatings,
      demoUserIds: Array.from(this.demoUserIds),
      staffMembers: Array.from(this.staffMembers.entries()),
      pendingNotifications: Array.from(this.pendingNotifications.entries()),
      globalBotConfig: this.globalBotConfig,
      appDownloadStats: this.appDownloadStats,
      savedAt: new Date().toISOString(),
    };
  }

  private initPersistence(): void {
    try {
      const dataDir = path.dirname(this.dataFilePath);
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }

      if (fs.existsSync(this.dataFilePath)) {
        const raw = fs.readFileSync(this.dataFilePath, 'utf-8');
        const parsed = JSON.parse(raw);
        this.applySnapshot(parsed);

        if (this.staffMembers.size === 0) {
          this.seedInitialStaff();
        } else {
          this.migrateStaffPasswords();
        }

        logger.info(`💾 DataStore restored from disk: [${this.users.size}] users, [${this.staffMembers.size}] staff, [${this.messages.length}] messages, [${this.matches.size}] matches`);
        this.purgeDemoUsers();
        this.seedInitialData();
        return;
      }
    } catch (e: any) {
      logger.error('Failed to load persisted datastore from disk:', e.message);
    }

    this.seedInitialStaff();
    this.seedInitialData();
    this.saveToDisk();
  }

  public async initCloudDatabase(): Promise<void> {
    const connected = await cloudDb.init();
    if (!connected) return;

    const cloudSnapshot = await cloudDb.loadSnapshot();
    if (cloudSnapshot && typeof cloudSnapshot === 'object') {
      this.applySnapshot(cloudSnapshot);
      if (this.staffMembers.size === 0) {
        this.seedInitialStaff();
      } else {
        this.migrateStaffPasswords();
      }
      this.purgeDemoUsers();
      this.seedInitialData();
      this.saveToDisk(false);
      logger.info(`☁️ DataStore hydrated from Cloud PostgreSQL: [${this.users.size}] users, [${this.staffMembers.size}] staff, [${this.messages.length}] messages, [${this.matches.size}] matches`);
    } else {
      await cloudDb.saveNow(this.buildSnapshot());
      logger.info(`☁️ Initialized Cloud PostgreSQL snapshot with [${this.users.size}] users & [${this.staffMembers.size}] staff`);
    }
  }

  public async flushCloudDatabase(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.saveToDisk(false);
    }
    if (cloudDb.isConfigured()) {
      await cloudDb.saveNow(this.buildSnapshot());
    }
    await cloudDb.close();
  }

  public getStorageStatus(): CloudStorageStatus {
    return cloudDb.getStatus();
  }

  public getDownloadStats(): {
    total: number;
    arm64: number;
    arm32: number;
    lastDownloadedAt: string | null;
  } {
    return { ...this.appDownloadStats };
  }

  public recordAppDownload(arch: 'arm64' | 'arm32'): {
    total: number;
    arm64: number;
    arm32: number;
    lastDownloadedAt: string | null;
  } {
    this.appDownloadStats.total += 1;
    if (arch === 'arm32') {
      this.appDownloadStats.arm32 += 1;
    } else {
      this.appDownloadStats.arm64 += 1;
    }
    this.appDownloadStats.lastDownloadedAt = new Date().toISOString();
    this.scheduleSave();
    return this.getDownloadStats();
  }

  private migrateStaffPasswords(): void {
    let migrated = false;
    for (const [id, member] of this.staffMembers.entries()) {
      if (member.password && !member.passwordHash) {
        member.passwordHash = bcrypt.hashSync(member.password, 12);
        delete member.password;
        this.staffMembers.set(id, member);
        migrated = true;
      } else if (member.password) {
        delete member.password;
        this.staffMembers.set(id, member);
        migrated = true;
      }
    }
    if (migrated) {
      this.saveToDisk();
      logger.info('🔐 Migrated legacy staff credentials to bcrypt hashes');
    }
  }

  private seedInitialStaff(): void {
    const envMaster = (process.env.ADMIN_MASTER_PASSWORD || process.env.ADMIN_INITIAL_PASSWORD || '').trim();
    const bootstrapSecret = envMaster.length >= 8 ? envMaster : crypto.randomBytes(12).toString('base64url');
    const passwordHash = bcrypt.hashSync(bootstrapSecret, 12);

    if (!envMaster) {
      logger.securityAlert('BOOTSTRAP_ADMIN_PASSWORD_GENERATED', {
        note: 'Set ADMIN_MASTER_PASSWORD environment variable or update admin password after login.',
      });
    }

    if (!this.staffMembers.has('staff-owner')) {
      this.staffMembers.set('staff-owner', {
        id: 'staff-owner',
        name: 'Ushara (Owner & Founder)',
        phone: '+94786799544',
        username: 'owner',
        role: 'super_admin',
        passwordHash,
        createdAt: new Date().toISOString(),
        isActive: true,
      });
    }
    if (!this.staffMembers.has('staff-admin')) {
      this.staffMembers.set('staff-admin', {
        id: 'staff-admin',
        name: 'Yaalu Head Moderator',
        phone: '+94770000000',
        username: 'admin',
        role: 'admin',
        passwordHash,
        createdAt: new Date().toISOString(),
        isActive: true,
      });
    }
  }

  // Purge fake demo profiles so only genuine accounts exist
  public purgeDemoUsers(): void {
    const demoPhones = new Set([
      '+94771234567',
      '+94772345678',
      '+94773456789',
      '+94774567890',
      '+447911123456',
    ]);

    const toDeleteIds = new Set<string>(this.demoUserIds);

    for (const [id, user] of this.users.entries()) {
      if (user.isBot) continue;
      if (demoPhones.has(user.phone)) {
        toDeleteIds.add(id);
      }
    }

    // Never purge managed bot accounts
    for (const id of Array.from(toDeleteIds)) {
      if (this.users.get(id)?.isBot) {
        toDeleteIds.delete(id);
        this.demoUserIds.delete(id);
      }
    }

    if (toDeleteIds.size === 0) return;

    logger.info(`🧹 Purging [${toDeleteIds.size}] demo users and associated fake data...`);

    for (const id of toDeleteIds) {
      this.users.delete(id);
      this.profiles.delete(id);
      this.demoUserIds.delete(id);
    }

    // Remove swipes involving demo users
    this.swipes = this.swipes.filter(
      (s) => !toDeleteIds.has(s.fromUserId) && !toDeleteIds.has(s.toUserId)
    );

    // Remove matches involving demo users
    for (const [matchId, match] of this.matches.entries()) {
      if (toDeleteIds.has(match.user1Id) || toDeleteIds.has(match.user2Id)) {
        this.matches.delete(matchId);
      }
    }

    // Remove messages involving demo users
    this.messages = this.messages.filter(
      (m) => !toDeleteIds.has(m.senderId) && !toDeleteIds.has(m.receiverId)
    );

    // Remove ratings involving demo users
    this.dateRatings = this.dateRatings.filter(
      (r) => !toDeleteIds.has(r.fromUserId) && !toDeleteIds.has(r.toUserId)
    );

    this.saveToDisk();
    logger.info(`✅ Demo users purged. Active authentic users: [${this.users.size}]`);
  }

  public saveToDisk(syncCloud = true): void {
    const dump = this.buildSnapshot();
    try {
      const dataDir = path.dirname(this.dataFilePath);
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }

      const tempPath = this.dataFilePath + '.tmp';
      fs.writeFileSync(tempPath, JSON.stringify(dump, null, 2), 'utf-8');
      fs.renameSync(tempPath, this.dataFilePath);
    } catch (err: any) {
      logger.error('Failed to persist datastore to disk:', err.message);
    }

    if (syncCloud) {
      cloudDb.enqueueSave(dump);
    }
  }

  public scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveToDisk();
    }, 500);
  }

  // --- Notification Queue Operations ---
  public queueNotification(
    userId: string,
    payload: Omit<UserNotification, 'id' | 'userId' | 'createdAt'>
  ): UserNotification {
    const notification: UserNotification = {
      id: uuidv4(),
      userId,
      type: payload.type,
      title: payload.title,
      body: payload.body,
      preview: payload.preview,
      matchId: payload.matchId,
      senderName: payload.senderName,
      createdAt: new Date().toISOString(),
    };

    const list = this.pendingNotifications.get(userId) || [];
    list.push(notification);
    // Keep at most 50 recent queued notifications per user
    if (list.length > 50) {
      list.splice(0, list.length - 50);
    }
    this.pendingNotifications.set(userId, list);
    this.scheduleSave();
    return notification;
  }

  public getPendingNotifications(userId: string): UserNotification[] {
    return [...(this.pendingNotifications.get(userId) || [])];
  }

  public ackNotifications(userId: string, ids?: string[]): void {
    if (!ids || ids.length === 0) {
      if (this.pendingNotifications.delete(userId)) {
        this.scheduleSave();
      }
      return;
    }
    const idSet = new Set(ids);
    const existing = this.pendingNotifications.get(userId);
    if (!existing) return;
    const remaining = existing.filter((n) => !idSet.has(n.id));
    if (remaining.length === 0) {
      this.pendingNotifications.delete(userId);
    } else {
      this.pendingNotifications.set(userId, remaining);
    }
    this.scheduleSave();
  }

  // --- Staff Operations ---
  public sanitizeStaffMember(member: StaffMember): PublicStaffMember {
    const { password: _p, passwordHash: _ph, ...safe } = member;
    return safe;
  }

  public getStaffMembers(): PublicStaffMember[] {
    return Array.from(this.staffMembers.values())
      .filter((s) => s.isActive)
      .map((s) => this.sanitizeStaffMember(s));
  }

  public verifyStaffPassword(member: StaffMember, candidate: string): boolean {
    if (!candidate) return false;

    // 1. Optional Render/production env override for master admins (super_admin / admin)
    const envMaster = (process.env.ADMIN_MASTER_PASSWORD || '').trim();
    if (
      envMaster.length >= 8 &&
      (member.role === 'super_admin' || member.role === 'admin')
    ) {
      const a = crypto.createHash('sha256').update(candidate).digest();
      const b = crypto.createHash('sha256').update(envMaster).digest();
      if (crypto.timingSafeEqual(a, b)) return true;
    }

    // 2. Verify against bcrypt hash stored on member
    if (member.passwordHash && bcrypt.compareSync(candidate, member.passwordHash)) {
      return true;
    }

    // 3. Fallback for unmigrated legacy plaintext record -> compare constant-time & auto-migrate
    if (member.password) {
      const a = crypto.createHash('sha256').update(candidate).digest();
      const b = crypto.createHash('sha256').update(member.password).digest();
      if (crypto.timingSafeEqual(a, b)) {
        member.passwordHash = bcrypt.hashSync(candidate, 12);
        delete member.password;
        this.staffMembers.set(member.id, member);
        this.saveToDisk();
        return true;
      }
    }

    return false;
  }

  public updateStaffPassword(staffId: string, newPassword: string): boolean {
    const member = this.staffMembers.get(staffId);
    if (!member || !member.isActive) return false;
    member.passwordHash = bcrypt.hashSync(newPassword, 12);
    delete member.password;
    this.staffMembers.set(staffId, member);
    this.saveToDisk();
    return true;
  }

  public addStaffMember(
    name: string,
    phone: string,
    username: string,
    role: StaffRole,
    password: string
  ): PublicStaffMember {
    const cleanPhone = phone.trim();
    const cleanUsername = username.trim().toLowerCase();
    const id = 'staff-' + uuidv4().substring(0, 8);
    const member: StaffMember = {
      id,
      name: name.trim(),
      phone: cleanPhone,
      username: cleanUsername,
      role,
      passwordHash: bcrypt.hashSync(password, 12),
      createdAt: new Date().toISOString(),
      isActive: true,
    };
    this.staffMembers.set(id, member);

    // If an existing user has this phone, update their role to match
    const existing = this.getUserByPhone(cleanPhone);
    if (existing) {
      existing.role = role === 'super_admin' ? 'admin' : (role as any);
      this.users.set(existing.id, existing);
    }

    this.scheduleSave();
    return this.sanitizeStaffMember(member);
  }

  public removeStaffMember(staffId: string): boolean {
    const member = this.staffMembers.get(staffId);
    if (!member) return false;
    // Cannot delete the primary owner
    if (member.role === 'super_admin' || member.phone === '+94786799544') return false;

    member.isActive = false;
    this.staffMembers.set(staffId, member);

    const user = this.getUserByPhone(member.phone);
    if (user && user.role !== 'admin') {
      user.role = 'user';
      this.users.set(user.id, user);
    }

    this.scheduleSave();
    return true;
  }

  // --- User Operations ---
  public getUserByPhone(phone: string): User | undefined {
    for (const user of this.users.values()) {
      if (user.phone === phone && !user.isDeleted) return user;
    }
    return undefined;
  }

  public getUserById(id: string): User | undefined {
    const user = this.users.get(id);
    return user && !user.isDeleted ? user : undefined;
  }

  public getProfileByUserId(userId: string): UserProfile | undefined {
    const profile = this.profiles.get(userId);
    if (profile && profile.photos && Array.isArray(profile.photos)) {
      profile.photos = profile.photos.map((p) =>
        p.replace(/&amp;#x2F;/g, '/').replace(/&#x2F;/g, '/').replace(/&amp;/g, '&')
      );
    }
    return profile;
  }

  public createUser(phone: string, email?: string): { user: User; profile: UserProfile } {
    // Deterministic static UUIDs for master accounts so session tokens never invalidate across restarts
    const userId = phone === '+94786799544'
      ? '78679954-4000-4000-8000-000000000001'
      : phone === '+94770000000'
      ? '77000000-0000-4000-8000-000000000000'
      : uuidv4();
    const now = new Date().toISOString();

    const newUser: User = {
      id: userId,
      phone,
      email,
      role: 'user',
      isBanned: false,
      isDeleted: false,
      subscriptionTier: 'free',
      subscriptionExpiresAt: null,
      dailySwipeCount: 0,
      lastSwipeReset: now,
      superLikesRemaining: 1, // 1 free super like on signup
      freeTrialUsed: false,
      blockedUserIds: [],
      createdAt: now,
      updatedAt: now,
    };

    const newProfile: UserProfile = {
      id: uuidv4(),
      userId,
      displayName: '',
      age: 21,
      birthDate: '2003-01-01',
      gender: 'other',
      interestedIn: ['female', 'male'],
      bio: '',
      photos: [],
      interests: [],
      datingIntention: 'dating',
      homeDistrict: 'Colombo',
      location: {
        latitude: 6.9271, // Colombo default
        longitude: 79.8612,
        city: 'Colombo',
        country: 'Sri Lanka',
        isPassportActive: false,
      },
      isStealthMode: false,
      verificationStatus: 'unverified',
      boostedUntil: null,
      lastActive: now,
      createdAt: now,
    };

    this.users.set(userId, newUser);
    this.profiles.set(userId, newProfile);

    // Clean user registration without fake demo matches
    this.scheduleSave();
    return { user: newUser, profile: newProfile };
  }

  public updateUser(userId: string, updates: Partial<User>): User | undefined {
    const user = this.getUserById(userId);
    if (!user) return undefined;

    const updatedUser = { ...user, ...updates, updatedAt: new Date().toISOString() };
    this.users.set(userId, updatedUser);
    this.scheduleSave();
    return updatedUser;
  }

  public updateProfile(userId: string, updates: Partial<UserProfile>): UserProfile | undefined {
    const profile = this.getProfileByUserId(userId);
    if (!profile) return undefined;

    if (updates.photos && Array.isArray(updates.photos)) {
      updates.photos = updates.photos.map((p) =>
        p.replace(/&amp;#x2F;/g, '/').replace(/&#x2F;/g, '/').replace(/&amp;/g, '&')
      );
    }

    const nextUpdates = { ...updates };
    if (nextUpdates.gender && !nextUpdates.interestedIn) {
      const normalizedGender = nextUpdates.gender.toLowerCase();
      if (normalizedGender === 'female') {
        nextUpdates.interestedIn = ['male'];
      } else if (normalizedGender === 'male') {
        nextUpdates.interestedIn = ['female'];
      }
    }

    const updatedProfile = { ...profile, ...nextUpdates };
    this.profiles.set(userId, updatedProfile);
    this.scheduleSave();
    return updatedProfile;
  }

  // Dating app rule: female users only see male users, male users only see female users
  private isGenderCompatible(viewerProfile: UserProfile, targetProfile: UserProfile): boolean {
    const viewerGender = (viewerProfile.gender || '').trim().toLowerCase();
    const targetGender = (targetProfile.gender || '').trim().toLowerCase();

    if (viewerGender === 'female') {
      return targetGender === 'male';
    }
    if (viewerGender === 'male') {
      return targetGender === 'female';
    }
    return true;
  }

  // Helper: identify admin accounts that must remain hidden from normal users
  private isHiddenAdminAccount(targetUser: User): boolean {
    return (
      targetUser.role === 'admin' ||
      targetUser.phone === '+94770000000' ||
      targetUser.phone === '+94711111111' ||
      targetUser.phone === '+94786799544' ||
      targetUser.id === 'yaalu-official-support'
    );
  }

  // --- Discovery Engine & Swipe Stack ---
  public getDiscoveryProfiles(
    userId: string,
    maxDistanceKm: number = 50,
    minAge: number = 18,
    maxAge: number = 60
  ): Array<UserProfile & { distanceKm: number }> {
    const currentUser = this.getUserById(userId);
    const currentProfile = this.getProfileByUserId(userId);
    if (!currentUser || !currentProfile) return [];

    // Reset daily swipe count if 24 hours elapsed
    this.checkAndResetDailySwipes(currentUser);

    // Collect already swiped user IDs
    const swipedUserIds = new Set<string>();
    for (const swipe of this.swipes) {
      if (swipe.fromUserId === userId) {
        swipedUserIds.add(swipe.toUserId);
      }
    }

    const blockedSet = new Set(currentUser.blockedUserIds);
    const eligible: Array<UserProfile & { distanceKm: number }> = [];

    const userLat = currentProfile.location.latitude;
    const userLon = currentProfile.location.longitude;

    for (const [targetUserId, profile] of this.profiles.entries()) {
      // Exclude self, already swiped, blocked, banned
      if (targetUserId === userId) continue;
      if (swipedUserIds.has(targetUserId)) continue;
      if (blockedSet.has(targetUserId)) continue;

      const targetUser = this.getUserById(targetUserId);
      if (!targetUser || targetUser.isBanned || targetUser.isDeleted) continue;
      if (targetUser.isBot && targetUser.botConfig && !targetUser.botConfig.enabled) continue;

      // Hide ONLY Admin accounts from normal users
      if (this.isHiddenAdminAccount(targetUser) && currentUser.role !== 'admin') {
        continue;
      }

      // Enforce strict opposite-gender visibility for male/female users
      if (!this.isGenderCompatible(currentProfile, profile)) {
        continue;
      }

      // Stealth mode check: If target user enabled stealth, they are ONLY visible to people they swiped right on
      if (profile.isStealthMode) {
        const hasTargetSwipedUser = this.swipes.some(
          (s) => s.fromUserId === targetUserId && s.toUserId === userId && s.action === 'right'
        );
        if (!hasTargetSwipedUser) continue;
      }

      // Age filter
      if (profile.age < minAge || profile.age > maxAge) continue;

      // Calculate real geospatial distance (Haversine)
      const distance = calculateDistanceKm(
        userLat,
        userLon,
        profile.location.latitude,
        profile.location.longitude
      );

      // Distance limit: If current user is VIP with Passport active, they can bypass local distance limit
      const isVip = currentUser.subscriptionTier !== 'free';
      if (!isVip && distance > maxDistanceKm) continue;

      eligible.push({
        ...profile,
        distanceKm: distance,
      });
    }

    const results = eligible;

    // Sort boosted profiles first, then by distance
    results.sort((a, b) => {
      const aBoosted = a.boostedUntil && new Date(a.boostedUntil) > new Date() ? 1 : 0;
      const bBoosted = b.boostedUntil && new Date(b.boostedUntil) > new Date() ? 1 : 0;
      if (aBoosted !== bBoosted) return bBoosted - aBoosted;
      return a.distanceKm - b.distanceKm;
    });

    return results;
  }

  // --- Real-time User Search Engine ---
  public searchProfiles(
    userId: string,
    options: {
      query?: string;
      district?: string;
      interest?: string;
      gender?: string;
      verifiedOnly?: boolean;
      minAge?: number;
      maxAge?: number;
    }
  ): Array<UserProfile & { distanceKm: number }> {
    const currentUser = this.getUserById(userId);
    const currentProfile = this.getProfileByUserId(userId);
    if (!currentUser || !currentProfile) return [];

    const blockedSet = new Set(currentUser.blockedUserIds);
    const eligible: Array<UserProfile & { distanceKm: number }> = [];

    const userLat = currentProfile.location.latitude;
    const userLon = currentProfile.location.longitude;

    const q = options.query?.trim().toLowerCase();
    const districtFilter = options.district?.trim().toLowerCase();
    const interestFilter = options.interest?.trim().toLowerCase();
    const genderFilter = options.gender?.trim().toLowerCase();

    for (const [targetUserId, profile] of this.profiles.entries()) {
      // Exclude self and blocked
      if (targetUserId === userId) continue;
      if (blockedSet.has(targetUserId)) continue;

      const targetUser = this.getUserById(targetUserId);
      if (!targetUser || targetUser.isBanned || targetUser.isDeleted) continue;
      if (targetUser.isBot && targetUser.botConfig && !targetUser.botConfig.enabled) continue;

      // Hide ONLY Admin accounts from normal users
      if (this.isHiddenAdminAccount(targetUser) && currentUser.role !== 'admin') {
        continue;
      }

      // Enforce strict opposite-gender visibility for male/female users
      if (!this.isGenderCompatible(currentProfile, profile)) {
        continue;
      }

      // Exclude stealth mode unless mutual interest
      if (profile.isStealthMode) {
        const hasTargetSwipedUser = this.swipes.some(
          (s) =>
            s.fromUserId === targetUserId &&
            s.toUserId === userId &&
            (s.action === 'right' || s.action === 'superlike')
        );
        if (!hasTargetSwipedUser) continue;
      }

      // Verified Only filter
      if (options.verifiedOnly && profile.verificationStatus !== 'verified') {
        continue;
      }

      // Explicit gender filter if provided
      if (genderFilter && genderFilter !== 'all') {
        if (profile.gender.toLowerCase() !== genderFilter) continue;
      }

      // District filter
      if (districtFilter && districtFilter !== 'all') {
        const matchDistrict =
          (profile.homeDistrict || '').toLowerCase().includes(districtFilter) ||
          profile.location.city.toLowerCase().includes(districtFilter);
        if (!matchDistrict) continue;
      }

      // Interest filter
      if (interestFilter && interestFilter !== 'all') {
        const hasInterest = profile.interests.some((i) =>
          i.toLowerCase().includes(interestFilter)
        );
        if (!hasInterest) continue;
      }

      // Age range filter
      if (options.minAge && profile.age < options.minAge) continue;
      if (options.maxAge && profile.age > options.maxAge) continue;

      // Search keyword query (Name, Bio, District, Interests)
      if (q && q.length > 0) {
        const nameMatch = profile.displayName.toLowerCase().includes(q);
        const bioMatch = profile.bio.toLowerCase().includes(q);
        const districtMatch =
          (profile.homeDistrict || '').toLowerCase().includes(q) ||
          profile.location.city.toLowerCase().includes(q);
        const interestMatch = profile.interests.some((i) => i.toLowerCase().includes(q));

        if (!nameMatch && !bioMatch && !districtMatch && !interestMatch) {
          continue;
        }
      }

      const distance = calculateDistanceKm(
        userLat,
        userLon,
        profile.location.latitude,
        profile.location.longitude
      );

      eligible.push({
        ...profile,
        distanceKm: distance,
      });
    }

    const results = eligible;

    // Sort: Verified and boosted first, then by closest distance
    results.sort((a, b) => {
      const aVerified = a.verificationStatus === 'verified' ? 1 : 0;
      const bVerified = b.verificationStatus === 'verified' ? 1 : 0;
      if (aVerified !== bVerified) return bVerified - aVerified;
      return a.distanceKm - b.distanceKm;
    });

    return results;
  }

  // --- Admin Dashboard & Moderation Operations ---
  public getAdminStats() {
    let totalUsers = 0;
    let verifiedUsers = 0;
    let bannedUsers = 0;
    let vipUsers = 0;
    let totalBots = 0;

    for (const u of this.users.values()) {
      if (u.isDeleted) continue;
      totalUsers++;
      if (u.isBanned) bannedUsers++;
      if (u.subscriptionTier !== 'free') vipUsers++;
      if (u.isBot) totalBots++;
    }

    for (const p of this.profiles.values()) {
      if (p.verificationStatus === 'verified') verifiedUsers++;
    }

    let totalRevenue = 0;
    for (const pay of this.payments.values()) {
      if (pay.status === 'success') {
        totalRevenue += pay.amount;
      }
    }

    return {
      totalUsers,
      verifiedUsers,
      bannedUsers,
      vipUsers,
      totalBots,
      totalMatches: this.matches.size,
      totalMessages: this.messages.length,
      totalReports: this.reports.length,
      totalPayments: this.payments.size,
      totalRevenueLkr: totalRevenue,
    };
  }

  public getAllUsersForAdmin(q?: string) {
    const list: any[] = [];
    const query = q?.toLowerCase().trim();

    for (const user of this.users.values()) {
      if (user.isDeleted) continue;
      const profile = this.profiles.get(user.id);
      if (query && query.length > 0) {
        const matchName = profile?.displayName.toLowerCase().includes(query);
        const matchPhone = user.phone.toLowerCase().includes(query);
        const matchDistrict = (profile?.homeDistrict || '').toLowerCase().includes(query);
        if (!matchName && !matchPhone && !matchDistrict) continue;
      }

      list.push({
        id: user.id,
        phone: user.phone,
        email: user.email,
        role: user.role,
        isBot: user.isBot === true,
        botConfig: user.botConfig,
        isBanned: user.isBanned,
        subscriptionTier: user.subscriptionTier,
        subscriptionExpiresAt: user.subscriptionExpiresAt,
        displayName: profile?.displayName || 'Unnamed User',
        age: profile?.age || 20,
        gender: profile?.gender || 'other',
        homeDistrict: profile?.homeDistrict || 'Colombo',
        verificationStatus: profile?.verificationStatus || 'unverified',
        isVerified: profile?.verificationStatus === 'verified',
        photos: profile?.photos || [],
        bio: profile?.bio || '',
        interests: profile?.interests || [],
        createdAt: user.createdAt,
      });
    }

    return list.reverse();
  }

  public setUserVerification(userId: string, isVerified: boolean): boolean {
    const profile = this.profiles.get(userId);
    if (!profile) return false;
    profile.verificationStatus = isVerified ? 'verified' : 'unverified';
    this.profiles.set(userId, profile);
    return true;
  }

  public setUserBanned(userId: string, isBanned: boolean): boolean {
    const user = this.users.get(userId);
    if (!user) return false;
    user.isBanned = isBanned;
    this.users.set(userId, user);
    return true;
  }

  public setUserSubscription(userId: string, tier: SubscriptionTier, durationDays: number): boolean {
    const user = this.users.get(userId);
    if (!user) return false;
    user.subscriptionTier = tier;
    user.subscriptionExpiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();
    user.superLikesRemaining += 5;
    this.users.set(userId, user);
    return true;
  }

  // Check and reset daily swipe quota (15 swipes/day for Free Tier)
  public checkAndResetDailySwipes(user: User): void {
    const lastReset = new Date(user.lastSwipeReset).getTime();
    const now = Date.now();
    const twentyFourHours = 24 * 60 * 60 * 1000;

    if (now - lastReset > twentyFourHours) {
      user.dailySwipeCount = 0;
      user.lastSwipeReset = new Date().toISOString();
      this.users.set(user.id, user);
    }
  }

  // --- Record Swipe & Atomic Match Engine ---
  public recordSwipe(
    fromUserId: string,
    toUserId: string,
    action: SwipeAction,
    superLikeMessage?: string
  ): { swipe: Swipe; isMatch: boolean; match?: Match; isNewMatch: boolean; alreadyLiked: boolean } {
    const user = this.getUserById(fromUserId);
    if (!user) throw new Error('User not found');

    const targetUser = this.getUserById(toUserId);
    if (!targetUser || (user.role !== 'admin' && this.isHiddenAdminAccount(targetUser))) {
      throw new Error('User not found');
    }

    const fromProfile = this.getProfileByUserId(fromUserId);
    const targetProfile = this.getProfileByUserId(toUserId);
    if (fromProfile && targetProfile && !this.isGenderCompatible(fromProfile, targetProfile)) {
      throw new Error('You can only interact with opposite-gender profiles');
    }

    // Core app is 100% free with unlimited swipes for early user acquisition!
    this.checkAndResetDailySwipes(user);

    const alreadyLiked =
      (action === 'right' || action === 'superlike') &&
      this.swipes.some(
        (s) =>
          s.fromUserId === fromUserId &&
          s.toUserId === toUserId &&
          (s.action === 'right' || s.action === 'superlike')
      );

    // Super Like check
    if (action === 'superlike') {
      if (user.superLikesRemaining <= 0) {
        throw new Error('NO_SUPER_LIKES_REMAINING');
      }
      user.superLikesRemaining -= 1;
    }

    user.dailySwipeCount += 1;
    this.users.set(user.id, user);

    const swipeId = uuidv4();
    const newSwipe: Swipe = {
      id: swipeId,
      fromUserId,
      toUserId,
      action,
      superLikeMessage,
      createdAt: new Date().toISOString(),
    };
    this.swipes.push(newSwipe);

    // Check mutual match condition
    let isMatch = false;
    let isNewMatch = false;
    let match: Match | undefined = undefined;

    if (action === 'right' || action === 'superlike') {
      // Find if toUserId has already swiped right or superliked fromUserId
      const counterpartSwipe = this.swipes.find(
        (s) =>
          s.fromUserId === toUserId &&
          s.toUserId === fromUserId &&
          (s.action === 'right' || s.action === 'superlike')
      );

      // Check if this match already exists
      const existingMatch = Array.from(this.matches.values()).find(
        (m) =>
          (m.user1Id === fromUserId && m.user2Id === toUserId) ||
          (m.user2Id === fromUserId && m.user1Id === toUserId)
      );

      const shouldBotAutoMatch =
        Boolean(targetUser?.isBot) &&
        targetUser?.botConfig?.enabled !== false &&
        targetUser?.botConfig?.autoMatchOnLike === true;

      if (existingMatch) {
        isMatch = true;
        match = existingMatch;
      } else if (counterpartSwipe || shouldBotAutoMatch) {
        if (!counterpartSwipe && shouldBotAutoMatch) {
          this.swipes.push({
            id: uuidv4(),
            fromUserId: toUserId,
            toUserId: fromUserId,
            action: 'right',
            createdAt: new Date().toISOString(),
          });
        }
        isMatch = true;
        isNewMatch = true;
        const matchId = uuidv4();
        match = {
          id: matchId,
          user1Id: fromUserId,
          user2Id: toUserId,
          createdAt: new Date().toISOString(),
          isActive: true,
        };
        this.matches.set(matchId, match);
        logger.info(`Match created between [${fromUserId}] and [${toUserId}]!`);
      }
    }

    this.scheduleSave();
    return { swipe: newSwipe, isMatch, match, isNewMatch, alreadyLiked };
  }

  // Rewind last swipe (Supports both free and VIP undo)
  public rewindLastSwipe(userId: string): Swipe | null {
    const user = this.getUserById(userId);
    if (!user) {
      throw new Error('User not found');
    }

    // Find the latest swipe from this user
    let lastIndex = -1;
    for (let i = this.swipes.length - 1; i >= 0; i--) {
      if (this.swipes[i].fromUserId === userId) {
        lastIndex = i;
        break;
      }
    }

    if (lastIndex === -1) return null;

    const [removedSwipe] = this.swipes.splice(lastIndex, 1);

    // If there was a match created because of this swipe, dissolve it
    for (const [matchId, match] of this.matches.entries()) {
      if (
        (match.user1Id === userId && match.user2Id === removedSwipe.toUserId) ||
        (match.user2Id === userId && match.user1Id === removedSwipe.toUserId)
      ) {
        this.matches.delete(matchId);
        break;
      }
    }

    return removedSwipe;
  }

  // --- Date Rating & Safety Verification Engine ---
  public addDateRating(
    fromUserId: string,
    toUserId: string,
    stars: number,
    tags: string[],
    review?: string
  ): DateRating {
    const rating: DateRating = {
      id: uuidv4(),
      fromUserId,
      toUserId,
      stars: Math.min(5, Math.max(1, stars)),
      tags: tags || [],
      review: review?.trim(),
      createdAt: new Date().toISOString(),
    };
    this.dateRatings.push(rating);
    logger.info(`Date rating recorded: User [${fromUserId}] rated User [${toUserId}] with [${stars}] stars.`);
    return rating;
  }

  public getDateRatingSummary(userId: string): {
    averageRating: number;
    totalRatings: number;
    tags: string[];
    badge: string;
  } {
    const ratings = this.dateRatings.filter((r) => r.toUserId === userId);
    if (ratings.length === 0) {
      return {
        averageRating: 5.0,
        totalRatings: 0,
        tags: ['New Yaalu Member', 'Verified Phone', 'Respectful Vibe'],
        badge: '⭐ New Member',
      };
    }
    const sum = ratings.reduce((acc, r) => acc + r.stars, 0);
    const avg = parseFloat((sum / ratings.length).toFixed(1));

    const tagCounts = new Map<string, number>();
    for (const r of ratings) {
      for (const t of r.tags) {
        tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
      }
    }
    const sortedTags = Array.from(tagCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map((e) => e[0])
      .slice(0, 5);

    let badge = '⭐ Top Rated Date';
    if (avg >= 4.8) badge = '🛡️ 100% Safe & Respectful';
    else if (avg >= 4.0) badge = '🤝 Highly Recommended';

    return {
      averageRating: avg,
      totalRatings: ratings.length,
      tags: sortedTags.length > 0 ? sortedTags : ['Respectful Companion', 'Safe Date'],
      badge,
    };
  }

  // Get Profiles that liked current user ("See Who Liked You" - Free for Females, VIP for Others)
  public getWhoLikedUser(userId: string): UserProfile[] {
    const user = this.getUserById(userId);
    const profile = this.getProfileByUserId(userId);
    const isFemale = profile?.gender?.toLowerCase() === 'female';
    const isVip = user && user.subscriptionTier !== 'free';

    if (!isVip && !isFemale) {
      throw new Error('VIP_REQUIRED_SEE_LIKES');
    }

    // Find all unique users who swiped right or superliked userId (newest first)
    const likerUserIds = Array.from(
      new Set(
        this.swipes
          .filter((s) => s.toUserId === userId && (s.action === 'right' || s.action === 'superlike'))
          .map((s) => s.fromUserId)
          .reverse()
      )
    );

    const profiles: UserProfile[] = [];
    for (const id of likerUserIds) {
      const likerUser = this.getUserById(id);
      if (!likerUser || likerUser.isBanned || likerUser.isDeleted) continue;
      if (user && user.role !== 'admin' && this.isHiddenAdminAccount(likerUser)) continue;
      const p = this.getProfileByUserId(id);
      if (!p) continue;
      if (profile && !this.isGenderCompatible(profile, p)) continue;
      profiles.push(p);
    }
    return profiles;
  }

  // --- Matches & Messaging ---
  public getUserMatches(userId: string): Array<{ match: Match; otherUserProfile: UserProfile }> {
    const requestingUser = this.getUserById(userId);
    const results: Array<{ match: Match; otherUserProfile: UserProfile }> = [];

    for (const match of this.matches.values()) {
      if (!match.isActive) continue;
      if (match.user1Id === userId || match.user2Id === userId) {
        const otherUserId = match.user1Id === userId ? match.user2Id : match.user1Id;
        const otherUser = this.getUserById(otherUserId);
        if (!otherUser || otherUser.isBanned || otherUser.isDeleted) continue;
        if (requestingUser && requestingUser.role !== 'admin' && this.isHiddenAdminAccount(otherUser)) {
          continue;
        }
        const profile = this.getProfileByUserId(otherUserId);
        if (profile) {
          results.push({ match, otherUserProfile: profile });
        }
      }
    }

    return results;
  }

  public getMessagesForMatch(matchId: string, requestingUserId: string): Message[] {
    const match = this.matches.get(matchId);
    if (!match) throw new Error('Match not found');

    // IDOR Protection: User MUST be a participant of the match
    if (match.user1Id !== requestingUserId && match.user2Id !== requestingUserId) {
      logger.securityAlert('UNAUTHORIZED_MATCH_ACCESS_ATTEMPT', {
        matchId,
        requestingUserId,
      });
      throw new Error('FORBIDDEN_MATCH_ACCESS');
    }

    const matchMessages = this.messages.filter((m) => m.matchId === matchId);
    // Deduplicate any accidental duplicates
    const unique: Message[] = [];
    for (const m of matchMessages) {
      const isDup = unique.some(
        (u) =>
          u.id === m.id ||
          (u.senderId === m.senderId &&
            u.content === m.content &&
            (u.mediaUrl || '') === (m.mediaUrl || '') &&
            Math.abs(new Date(u.createdAt).getTime() - new Date(m.createdAt).getTime()) < 2500)
      );
      if (!isDup) {
        unique.push(m);
      }
    }
    return unique;
  }

  public addMessage(
    matchId: string,
    senderId: string,
    content: string,
    mediaUrl?: string,
    isVoiceNote: boolean = false,
    isBlurred: boolean = false
  ): Message {
    const match = this.matches.get(matchId);
    if (!match || !match.isActive) throw new Error('Invalid match');

    // IDOR verification
    if (match.user1Id !== senderId && match.user2Id !== senderId) {
      throw new Error('FORBIDDEN_MESSAGE_SEND');
    }

    // Deduplication guard: Check if an identical message was sent in this match from this sender within 2.5 seconds
    const recentDuplicate = this.messages.slice(-10).reverse().find(
      (m) =>
        m.matchId === matchId &&
        m.senderId === senderId &&
        m.content === content &&
        (m.mediaUrl || '') === (mediaUrl || '') &&
        Date.now() - new Date(m.createdAt).getTime() < 2500
    );
    if (recentDuplicate) {
      logger.info(`Duplicate message submission prevented for match [${matchId}]: "${content}"`);
      return recentDuplicate;
    }

    const receiverId = match.user1Id === senderId ? match.user2Id : match.user1Id;
    const now = new Date().toISOString();

    const msg: Message = {
      id: uuidv4(),
      matchId,
      senderId,
      receiverId,
      content,
      mediaUrl,
      isBlurred: Boolean(isBlurred),
      isVoiceNote,
      isRead: false,
      createdAt: now,
    };

    this.messages.push(msg);
    match.lastMessageAt = now;
    this.matches.set(matchId, match);
    this.scheduleSave();

    return msg;
  }

  // Toggle blur for photo message (user consent)
  public toggleMessageBlur(messageId: string, requestingUserId: string): Message {
    const msg = this.messages.find((m) => m.id === messageId);
    if (!msg) throw new Error('Message not found');

    if (msg.receiverId !== requestingUserId && msg.senderId !== requestingUserId) {
      throw new Error('FORBIDDEN');
    }

    msg.isBlurred = !msg.isBlurred;
    this.scheduleSave();
    return msg;
  }

  // Report User (Apple Guideline 1.2 & Google Play UGC Requirement)
  public createReport(
    reporterId: string,
    reportedUserId: string,
    reason: Report['reason'],
    description?: string
  ): Report {
    const report: Report = {
      id: uuidv4(),
      reporterId,
      reportedUserId,
      reason,
      description,
      createdAt: new Date().toISOString(),
    };
    this.reports.push(report);

    // Auto-block reported user for the reporter
    const reporter = this.getUserById(reporterId);
    if (reporter && !reporter.blockedUserIds.includes(reportedUserId)) {
      reporter.blockedUserIds.push(reportedUserId);
      this.users.set(reporterId, reporter);
    }

    logger.info(`User [${reporterId}] reported user [${reportedUserId}] for [${reason}]`);
    return report;
  }

  // Block User
  public blockUser(userId: string, targetUserId: string): void {
    const user = this.getUserById(userId);
    if (!user) return;
    if (!user.blockedUserIds.includes(targetUserId)) {
      user.blockedUserIds.push(targetUserId);
      this.users.set(userId, user);
    }
  }

  // Account Deletion (Apple Guideline 5.1.1(v) & GDPR requirement)
  public deleteUserAccount(userId: string): void {
    const user = this.users.get(userId);
    if (user) {
      user.isDeleted = true;
      user.phone = `deleted_${uuidv4()}`;
      user.email = undefined;
      this.users.set(userId, user);
    }
    this.profiles.delete(userId);
    // Deactivate matches
    for (const match of this.matches.values()) {
      if (match.user1Id === userId || match.user2Id === userId) {
        match.isActive = false;
      }
    }
    logger.info(`Account permanently deleted: [${userId}]`);
    this.scheduleSave();
  }

  // VIP Subscription Activation (PayHere / Bank Transfer / Apple / Google IAP)
  public activateSubscription(
    userId: string,
    tier: SubscriptionTier,
    provider: 'payhere' | 'apple_iap' | 'google_play' | 'bank_transfer',
    amount: number,
    orderId: string,
    extra?: { bankName?: string; referenceCode?: string; slipNote?: string }
  ): PaymentTransaction {
    const user = this.getUserById(userId);
    if (!user) throw new Error('User not found');

    const durationDays =
      tier === 'vip_weekly' ? 7 : tier === 'vip_monthly' ? 30 : tier === 'vip_3month' ? 90 : 365;

    const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();

    user.subscriptionTier = tier;
    user.subscriptionExpiresAt = expiresAt;
    user.superLikesRemaining += 5; // Add VIP Super Likes
    this.users.set(userId, user);

    const transaction: PaymentTransaction = {
      id: uuidv4(),
      userId,
      orderId,
      amount,
      currency: 'LKR',
      tier,
      provider,
      status: 'success',
      bankName: extra?.bankName,
      referenceCode: extra?.referenceCode,
      slipNote: extra?.slipNote,
      createdAt: new Date().toISOString(),
    };
    this.payments.set(transaction.id, transaction);

    logger.info(`VIP Activated for user [${userId}], Tier: [${tier}], Provider: [${provider}], Expires: [${expiresAt}]`);
    this.scheduleSave();
    return transaction;
  }

  // --- Female Bot Accounts & Admin Bot Chat Control ---
  public getBotsForAdmin() {
    const bots: any[] = [];
    for (const user of this.users.values()) {
      if (!user.isBot || user.isDeleted) continue;
      const profile = this.getProfileByUserId(user.id);
      const botMatches = Array.from(this.matches.values()).filter(
        (m) => m.isActive && (m.user1Id === user.id || m.user2Id === user.id)
      );
      const botMessages = this.messages.filter(
        (m) => m.senderId === user.id || m.receiverId === user.id
      );

      bots.push({
        id: user.id,
        phone: user.phone,
        isBot: true,
        botConfig: user.botConfig || { ...this.globalBotConfig },
        displayName: profile?.displayName || 'Bot',
        age: profile?.age || 22,
        gender: profile?.gender || 'female',
        bio: profile?.bio || '',
        homeDistrict: profile?.homeDistrict || 'Colombo',
        city: profile?.location?.city || 'Colombo',
        photos: profile?.photos || [],
        interests: profile?.interests || [],
        datingIntention: profile?.datingIntention || 'dating',
        matchCount: botMatches.length,
        messageCount: botMessages.length,
        createdAt: user.createdAt,
      });
    }
    return bots;
  }

  public getBotConversations(botId: string) {
    const bot = this.getUserById(botId);
    if (!bot || !bot.isBot) return [];

    const conversations: any[] = [];
    for (const match of this.matches.values()) {
      if (!match.isActive) continue;
      if (match.user1Id !== botId && match.user2Id !== botId) continue;
      const otherId = match.user1Id === botId ? match.user2Id : match.user1Id;
      const otherProfile = this.getProfileByUserId(otherId);
      const otherUser = this.getUserById(otherId);
      const msgs = this.messages.filter((m) => m.matchId === match.id).slice(-25);

      conversations.push({
        matchId: match.id,
        lastMessageAt: match.lastMessageAt || match.createdAt,
        otherUser: {
          id: otherId,
          displayName: otherProfile?.displayName || otherUser?.phone || 'User',
          phone: otherUser?.phone || '',
          photo: otherProfile?.photos?.[0] || '',
        },
        messages: msgs,
      });
    }

    conversations.sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());
    return conversations;
  }

  public updateBotSettings(
    botId: string,
    configPatch: Partial<BotChatConfig>,
    profilePatch?: {
      displayName?: string;
      age?: number;
      bio?: string;
      homeDistrict?: string;
      photos?: string[];
      interests?: string[];
    }
  ) {
    const user = this.getUserById(botId);
    if (!user || !user.isBot) return null;

    const currentConfig = user.botConfig || { ...this.globalBotConfig };
    const nextConfig: BotChatConfig = {
      ...currentConfig,
      ...configPatch,
      replyDelayMs:
        configPatch.replyDelayMs !== undefined
          ? Math.max(500, Math.min(25000, Number(configPatch.replyDelayMs) || 1800))
          : currentConfig.replyDelayMs,
      customReplies: Array.isArray(configPatch.customReplies)
        ? configPatch.customReplies.map((r) => String(r).trim()).filter(Boolean)
        : currentConfig.customReplies,
    };

    user.botConfig = nextConfig;
    user.updatedAt = new Date().toISOString();
    this.users.set(botId, user);

    if (profilePatch) {
      const profile = this.getProfileByUserId(botId);
      if (profile) {
        if (profilePatch.displayName) profile.displayName = profilePatch.displayName.trim();
        if (profilePatch.age) profile.age = Math.max(18, Math.min(60, Number(profilePatch.age)));
        if (profilePatch.bio !== undefined) profile.bio = profilePatch.bio.trim();
        if (profilePatch.homeDistrict) {
          profile.homeDistrict = profilePatch.homeDistrict.trim();
          profile.location.city = profilePatch.homeDistrict.trim();
        }
        if (Array.isArray(profilePatch.photos) && profilePatch.photos.length > 0) {
          profile.photos = profilePatch.photos.map((p) => String(p).trim()).filter(Boolean);
        }
        if (Array.isArray(profilePatch.interests) && profilePatch.interests.length > 0) {
          profile.interests = profilePatch.interests.map((i) => String(i).trim()).filter(Boolean);
        }
        this.profiles.set(botId, profile);
      }
    }

    this.scheduleSave();
    return { user, profile: this.getProfileByUserId(botId) };
  }

  public deleteBotAccount(botId: string): boolean {
    const user = this.getUserById(botId);
    if (!user || !user.isBot) return false;
    this.deleteUserAccount(botId);
    return true;
  }

  public applyGlobalBotSettings(configPatch: Partial<BotChatConfig>, applyToAllBots: boolean = true) {
    const nextGlobal: BotChatConfig = {
      ...this.globalBotConfig,
      ...configPatch,
      replyDelayMs:
        configPatch.replyDelayMs !== undefined
          ? Math.max(500, Math.min(25000, Number(configPatch.replyDelayMs) || 1800))
          : this.globalBotConfig.replyDelayMs,
      customReplies: Array.isArray(configPatch.customReplies)
        ? configPatch.customReplies.map((r) => String(r).trim()).filter(Boolean)
        : this.globalBotConfig.customReplies,
    };

    this.globalBotConfig = nextGlobal;

    let updatedCount = 0;
    if (applyToAllBots) {
      for (const [id, user] of this.users.entries()) {
        if (!user.isBot || user.isDeleted) continue;
        user.botConfig = {
          ...nextGlobal,
          customReplies: [...nextGlobal.customReplies],
        };
        user.updatedAt = new Date().toISOString();
        this.users.set(id, user);
        updatedCount++;
      }
    }

    this.scheduleSave();
    return { globalBotConfig: this.globalBotConfig, updatedCount };
  }

  public createBotAccount(params: {
    displayName: string;
    age: number;
    bio: string;
    homeDistrict: string;
    photoUrl?: string;
    interests?: string[];
  }) {
    const now = new Date().toISOString();
    const botId = uuidv4();
    const randomSuffix = Math.floor(1000000 + Math.random() * 9000000);
    const phone = `+9470${randomSuffix}`;

    const user: User = {
      id: botId,
      phone,
      role: 'user',
      isBanned: false,
      isDeleted: false,
      isBot: true,
      botConfig: {
        ...this.globalBotConfig,
        customReplies: [...this.globalBotConfig.customReplies],
      },
      subscriptionTier: 'vip_monthly',
      subscriptionExpiresAt: null,
      dailySwipeCount: 0,
      lastSwipeReset: now,
      superLikesRemaining: 99,
      freeTrialUsed: false,
      blockedUserIds: [],
      createdAt: now,
      updatedAt: now,
    };

    const district = params.homeDistrict.trim() || 'Colombo';
    const photo =
      params.photoUrl?.trim() ||
      'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=800&q=80';

    const profile: UserProfile = {
      id: uuidv4(),
      userId: botId,
      displayName: params.displayName.trim(),
      age: Math.max(18, Math.min(60, Number(params.age) || 22)),
      birthDate: `${new Date().getFullYear() - (Number(params.age) || 22)}-05-15`,
      gender: 'female',
      interestedIn: ['male', 'female'],
      bio: params.bio.trim(),
      photos: [photo],
      interests: params.interests && params.interests.length > 0 ? params.interests : ['Coffee & Cafes', 'Travel', 'Music'],
      datingIntention: 'dating',
      homeDistrict: district,
      location: {
        latitude: 6.9271,
        longitude: 79.8612,
        city: district,
        country: 'Sri Lanka',
        isPassportActive: false,
      },
      isStealthMode: false,
      verificationStatus: 'verified',
      boostedUntil: null,
      lastActive: now,
      createdAt: now,
    };

    this.users.set(botId, user);
    this.profiles.set(botId, profile);
    this.scheduleSave();
    return { user, profile };
  }

  public seedFemaleBots(): void {
    const now = new Date().toISOString();
    const defaultBots = [
      {
        id: 'b0700001-0000-4000-8000-000000000001',
        phone: '+94700000001',
        displayName: 'Kavindi Perera',
        age: 22,
        birthDate: '2004-03-14',
        district: 'Colombo',
        lat: 6.9147,
        lon: 79.863,
        bio: 'Colombo girl who loves sunset walks at Galle Face, iced coffee & good music ☕✨',
        interests: ['Foodie & Cafes', 'Beach Trips', 'Acoustic Music', 'Ceylon Tea'],
        intention: 'dating' as const,
        photos: [
          'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=800&q=80',
          'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?auto=format&fit=crop&w=800&q=80',
        ],
        greeting: 'Hey {name}! 😊 So glad we matched! Colombo paththe ada weather eka maru ne? ☕',
      },
      {
        id: 'b0700002-0000-4000-8000-000000000002',
        phone: '+94700000002',
        displayName: 'Sethumi Silva',
        age: 23,
        birthDate: '2003-07-21',
        district: 'Mount Lavinia',
        lat: 6.8301,
        lon: 79.8636,
        bio: 'Law student • Sunset chaser • Always down for kottu and late night drives 🌊🎶',
        interests: ['Kottu Lover', 'Beach Trips', 'Road Trips', 'Photography'],
        intention: 'casual' as const,
        photos: [
          'https://images.unsplash.com/photo-1517841905240-472988babdf9?auto=format&fit=crop&w=800&q=80',
          'https://images.unsplash.com/photo-1529626455594-4ff0802cfb7e?auto=format&fit=crop&w=800&q=80',
        ],
        greeting: 'Hiii {name}! 💕 Thanks for swiping right! Kohomada oyaage dawasa?',
      },
      {
        id: 'b0700003-0000-4000-8000-000000000003',
        phone: '+94700000003',
        displayName: 'Nethmi Jayawardena',
        age: 21,
        birthDate: '2005-01-19',
        district: 'Negombo',
        lat: 7.2008,
        lon: 79.8737,
        bio: 'Creative soul & weekend traveller 📸 Looking for genuine vibes and fun conversations 💕',
        interests: ['Photography', 'Travel', 'Fashion', 'Surfing'],
        intention: 'coffee' as const,
        photos: [
          'https://images.unsplash.com/photo-1494790108377-be9c29b29330?auto=format&fit=crop&w=800&q=80',
          'https://images.unsplash.com/photo-1531746020798-e6953c6e8e04?auto=format&fit=crop&w=800&q=80',
        ],
        greeting: 'Hey {name}! ✨ Love your vibe! Negombo or Colombo paththe da inne?',
      },
      {
        id: 'b0700004-0000-4000-8000-000000000004',
        phone: '+94700000004',
        displayName: 'Dinithi Fernando',
        age: 24,
        birthDate: '2002-09-08',
        district: 'Nugegoda',
        lat: 6.8649,
        lon: 79.8997,
        bio: 'UI designer, Ceylon tea addict & dog mom 🐶 Let us match if you have good humor!',
        interests: ['Art & Design', 'Fitness & Gym', 'Ceylon Tea', 'Dog Lover'],
        intention: 'serious' as const,
        photos: [
          'https://images.unsplash.com/photo-1544005313-94ddf0286df2?auto=format&fit=crop&w=800&q=80',
          'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=800&q=80',
        ],
        greeting: 'Hi {name}! 😊 Nice match! Ada mokada karanne, free da tikak chat karanna?',
      },
      {
        id: 'b0700005-0000-4000-8000-000000000005',
        phone: '+94700000005',
        displayName: 'Amaya Wickramasinghe',
        age: 22,
        birthDate: '2004-11-02',
        district: 'Gampaha',
        lat: 7.084,
        lon: 79.9939,
        bio: 'Art lover, music & spontaneous weekend road trips 🌿✨ Let us vibe and grab coffee!',
        interests: ['Hiking & Knuckles', 'Art & Design', 'Acoustic Music', 'Cat Lover'],
        intention: 'friendship' as const,
        photos: [
          'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?auto=format&fit=crop&w=800&q=80',
          'https://images.unsplash.com/photo-1517841905240-472988babdf9?auto=format&fit=crop&w=800&q=80',
        ],
        greeting: 'Hello {name}! 🌿 Happy we matched on Yaalu! Tell me something fun about you 😊',
      },
    ];

    let seededAny = false;
    for (const b of defaultBots) {
      if (this.users.has(b.id)) continue;

      const user: User = {
        id: b.id,
        phone: b.phone,
        role: 'user',
        isBanned: false,
        isDeleted: false,
        isBot: true,
        botConfig: {
          ...this.globalBotConfig,
          autoGreetingMessage: b.greeting,
          customReplies: [...this.globalBotConfig.customReplies],
        },
        subscriptionTier: 'vip_monthly',
        subscriptionExpiresAt: null,
        dailySwipeCount: 0,
        lastSwipeReset: now,
        superLikesRemaining: 99,
        freeTrialUsed: false,
        blockedUserIds: [],
        createdAt: now,
        updatedAt: now,
      };

      const profile: UserProfile = {
        id: uuidv4(),
        userId: b.id,
        displayName: b.displayName,
        age: b.age,
        birthDate: b.birthDate,
        gender: 'female',
        interestedIn: ['male', 'female'],
        bio: b.bio,
        photos: b.photos,
        interests: b.interests,
        datingIntention: b.intention,
        homeDistrict: b.district,
        location: {
          latitude: b.lat,
          longitude: b.lon,
          city: b.district,
          country: 'Sri Lanka',
          isPassportActive: false,
        },
        isStealthMode: false,
        verificationStatus: 'verified',
        boostedUntil: null,
        lastActive: now,
        createdAt: now,
      };

      this.users.set(b.id, user);
      this.profiles.set(b.id, profile);
      seededAny = true;
    }

    if (seededAny) {
      logger.info('🤖 Seeded 5 Female Bot Accounts for Yaalu Discovery & Chat');
    }
  }

  // Seed master administrators & female bot accounts
  private seedInitialData() {
    this.purgeDemoUsers();

    // 1. Seed Yaalu Master Administrator (+94770000000)
    const adminPhone = '+94770000000';
    let adminUser = this.getUserByPhone(adminPhone);
    if (!adminUser) {
      const { user, profile } = this.createUser(adminPhone, 'admin@yaalu.lk');
      user.role = 'admin';
      user.subscriptionTier = 'vip_annual';
      this.users.set(user.id, user);
      profile.displayName = 'Yaalu Admin';
      profile.bio = 'Yaalu Official System Administrator & Security Lead';
      profile.verificationStatus = 'verified';
      profile.photos = ['https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=800&q=80'];
      this.updateProfile(user.id, profile);
    }

    // 2. Seed Yaalu Platform Owner (+94786799544)
    const ownerPhone = '+94786799544';
    let ownerUser = this.getUserByPhone(ownerPhone);
    if (!ownerUser) {
      const { user, profile } = this.createUser(ownerPhone, 'owner@yaalu.lk');
      user.role = 'admin';
      user.subscriptionTier = 'vip_annual';
      user.superLikesRemaining = 999;
      this.users.set(user.id, user);
      profile.displayName = 'Ushara';
      profile.bio = 'Yaalu Platform Owner';
      profile.verificationStatus = 'verified';
      profile.photos = ['https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?auto=format&fit=crop&w=800&q=80'];
      this.updateProfile(user.id, profile);
    }

    // 3. Seed 5 Sri Lankan Female Bot Accounts (only if not already present)
    this.seedFemaleBots();

    this.saveToDisk();
  }
}

export const db = new DataStore();

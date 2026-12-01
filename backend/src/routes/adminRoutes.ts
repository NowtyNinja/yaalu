import { Router } from 'express';
import { AdminController } from '../controllers/adminController';
import { authenticateJwt } from '../middlewares/authMiddleware';
import { requireAdmin } from '../middlewares/adminMiddleware';
import { adminLoginRateLimiter } from '../middlewares/rateLimiter';
import { noCacheHeaders } from '../middlewares/security';

const router = Router();

// Public: Admin Login (Protected by strict rate limiting & brute-force lockout)
router.post('/login', noCacheHeaders, adminLoginRateLimiter, AdminController.login);

// Protected: Admin only
router.use(noCacheHeaders);
router.use(authenticateJwt);
router.use(requireAdmin);

// Change Admin Password
router.post('/change-password', AdminController.changePassword);

// Analytics & Dashboard KPIs
router.get('/stats', AdminController.getStats);

// User Management
router.get('/users', AdminController.getUsers);
router.patch('/users/:userId/verify', AdminController.toggleVerify);
router.patch('/users/:userId/ban', AdminController.toggleBan);
router.patch('/users/:userId/vip', AdminController.grantVip);
router.post('/purge-demo', AdminController.purgeDemoData);

// Moderation & UGC Safety Reports
router.get('/reports', AdminController.getReports);
router.delete('/reports/:reportId', AdminController.resolveReport);

// Payments & Bank Transfer Slip Approvals
router.get('/payments', AdminController.getPayments);
router.post('/payments/:paymentId/approve', AdminController.approvePayment);

// Staff Management
router.get('/staff', AdminController.getStaff);
router.post('/staff', AdminController.createStaff);
router.delete('/staff/:staffId', AdminController.removeStaff);

// Firebase & SMS Gateway Credentials Management
router.get('/firebase-config', AdminController.getFirebaseConfig);
router.post('/firebase-config', AdminController.updateFirebaseConfig);
router.post('/test-sms', AdminController.testSms);
router.get('/sms-logs', AdminController.getSmsLogs);

// Female Bot Accounts & Chat Settings Control
router.get('/bots', AdminController.getBots);
router.post('/bots', AdminController.createBot);
router.post('/bots/seed', AdminController.seedBots);
router.put('/bots/global', AdminController.updateGlobalBotConfig);
router.patch('/bots/global', AdminController.updateGlobalBotConfig);
router.patch('/bots/:botId', AdminController.updateBot);
router.delete('/bots/:botId', AdminController.deleteBot);
router.get('/bots/:botId/conversations', AdminController.getBotConversations);
router.post('/bots/:botId/send-message', AdminController.sendBotMessage);

export default router;

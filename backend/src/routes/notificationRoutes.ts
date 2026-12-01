import { Router, Response } from 'express';
import { authenticateJwt, AuthenticatedRequest } from '../middlewares/authMiddleware';
import { db } from '../database/store';
import { sendSuccess } from '../utils/response';

const router = Router();

router.use(authenticateJwt);

// Fetch queued/pending push notifications for the authenticated user
router.get('/pending', (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const notifications = db.getPendingNotifications(userId);

  if (req.query.ack === '1' && notifications.length > 0) {
    db.ackNotifications(
      userId,
      notifications.map((n) => n.id)
    );
  }

  sendSuccess(res, { notifications }, 'Pending notifications retrieved');
});

// Acknowledge delivered notifications so they are removed from the queue
router.post('/ack', (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : undefined;
  db.ackNotifications(userId, ids);
  sendSuccess(res, { acknowledged: true }, 'Notifications acknowledged');
});

export default router;

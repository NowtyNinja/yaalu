import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { createApp } from './app';
import { config } from './config';
import { db } from './database/store';
import { initializeSockets } from './sockets/chatSocket';
import { logger } from './utils/logger';
import { KeepAliveService } from './services/keepAliveService';

const app = createApp();
const server = http.createServer(app);

// Initialize Real-time Socket.io
const io = new SocketIOServer(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
  pingTimeout: 30000,
  pingInterval: 10000,
});

initializeSockets(io);

async function bootstrap() {
  await db.initCloudDatabase();

  server.listen(config.port, '0.0.0.0', () => {
    const dbStatus = db.getStorageStatus();
    logger.info(`=======================================================`);
    logger.info(`🔥 YAALU Dating App API Server successfully started!`);
    logger.info(`🚀 Listening on port: ${config.port}`);
    logger.info(`🛡️ Environment: ${config.nodeEnv}`);
    logger.info(`💾 Database: ${dbStatus.mode} (${dbStatus.provider}, connected=${dbStatus.connected})`);
    logger.info(`🔒 Security Engine: Zero-Trust Active (Anti-SQLi, Anti-XSS, RateLimited)`);
    logger.info(`📡 API Base: http://localhost:${config.port}${config.apiPrefix}`);
    logger.info(`=======================================================`);

    // Start 24/7 Keep-Alive heartbeat to prevent Render idle sleep
    KeepAliveService.start();
  });
}

void bootstrap();

// Handle graceful shutdown
const shutdown = async () => {
  logger.info('Shutting down server gracefully...');
  KeepAliveService.stop();
  await db.flushCloudDatabase();
  server.close(() => {
    logger.info('HTTP server closed.');
    process.exit(0);
  });
};

process.on('uncaughtException', (err) => {
  logger.error(`Uncaught Exception caught: ${err.message}`, { stack: err.stack });
});
process.on('unhandledRejection', (reason) => {
  logger.error(`Unhandled Rejection caught: ${reason}`);
});

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

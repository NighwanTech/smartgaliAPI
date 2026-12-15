import dns from 'dns';
dns.setDefaultResultOrder('ipv4first');

import { logger } from './utils/logger.js';
import http from 'http';
import app from './app.js';
import env from './config/env.js';
import sequelize, { connectDB } from './config/db.js';
import { initSocket } from './socket.js';
import { closeRedisClients, createRedisClients } from './config/redis.js';
import { closeQueueInfrastructure } from './infrastructure/queues/index.js';
import {
  startInProcessOutboxRelay,
  stopInProcessOutboxRelay,
} from './modules/outbox/outbox.dispatcher.js';

// Import enterprise models to ensure they are registered before sync
import './modules/message_receipt/message_receipt.model.js';
import './modules/message_reaction/message_reaction.model.js';
import './modules/message_deletion/message_deletion.model.js';
import './modules/audit_log/audit_log.model.js';
import './modules/outbox/outbox_event.model.js';
import './modules/user_devices/user_device.model.js';
import './modules/complaint_master/index.js';
import './modules/business_category/business_search_synonym.model.js';
import './modules/business_category/business_search_log.model.js';
import { ensureBusinessKycReady } from './modules/business_kyc/business_kyc.service.js';
let httpServer;
let io;
let shuttingDown = false;

const startServer = async () => {
  try {
    // 1. Connect to Database
    await connectDB();
    await ensureBusinessKycReady();
    await createRedisClients();

    // 2. Wrap Express app in a raw http.Server so Socket.IO can share the port
    httpServer = http.createServer(app);

    // 3. Attach Socket.IO (online presence, real-time message delivery)
    io = initSocket(httpServer);

    // 4. Expose io globally so services can broadcast messages after DB writes
    //    Usage in service: import { getIO } from '../../socket.js'; getIO().to(...)
    app.set('io', io);

    // 5. Start listening
    httpServer.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`❌ Port ${env.port} is already in use by another process.`);
        console.error(`👉 Run 'npm run kill:port' or terminate the process using port ${env.port}.`);
      } else {
        console.error('❌ Server HTTP error:', err.message);
      }
      process.exit(1);
    });

    httpServer.listen(env.port, '0.0.0.0', () => {
      console.log(`🌐 Localhost: http://localhost:${env.port}`);
      console.log(`📱 LAN Network (for Phone): http://192.168.31.15:${env.port}`);
      console.log(`🚀 Server running in ${env.nodeEnv} mode on port ${env.port}`);
      console.log(`🔌 Socket.IO attached — real-time presence & messaging active`);
      startInProcessOutboxRelay({ io });
    });

  } catch (error) {
    console.error('❌ Failed to start the server:', error);
    process.exit(1);
  }
};

startServer();

const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received; closing server resources...`);
  const forceExit = setTimeout(() => process.exit(1), 10000);
  forceExit.unref();
  try {
    if (io) await new Promise((resolve) => io.close(resolve));
    stopInProcessOutboxRelay();
    if (httpServer?.listening) await new Promise((resolve) => httpServer.close(resolve));
    // Close BullMQ queue producers (API does not run workers)
    await closeQueueInfrastructure();
    await closeRedisClients();
    if (sequelize) {
      await sequelize.close();
      console.log('Database connections closed.');
    }
    process.exitCode = 0;
  } catch (error) {
    console.error('Failed to shut down cleanly:', error);
    process.exitCode = 1;
  } finally {
    clearTimeout(forceExit);
  }
};

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGUSR2', async () => {
  await shutdown('SIGUSR2');
  if (process.platform === 'win32') {
    process.exit(0);
  } else {
    try {
      process.kill(process.pid, 'SIGUSR2');
    } catch {
      process.exit(0);
    }
  }
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (err) => {
  console.error(`Unhandled Rejection: ${err.message}`);
});

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
  console.error(`Uncaught Exception: ${err.message}`);
  process.exit(1);
});

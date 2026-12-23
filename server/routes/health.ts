import { Router } from 'express';
import { getDatabaseStatus } from '../config/db.ts';
import { getSocketStats } from '../socket/index.ts';
import { probePythonAIService } from './ai.ts';

export const healthRouter = Router();

healthRouter.get('/health', async (_req, res) => {
  const db = getDatabaseStatus();
  const socket = getSocketStats();
  const aiService = await probePythonAIService(1200);

  res.json({
    service: 'SYNORA Backend API',
    phase: 'Phase 2 — Auth & Meeting Management',
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    runtime: {
      nodeVersion: process.version,
      express: true,
      port: Number(process.env.PORT) || 3000,
      appUrl: (process.env.APP_URL || '').replace(/\/$/, '') || null,
      environment: process.env.NODE_ENV || 'development',
    },
    database: db,
    socket,
    aiService,
  });
});

healthRouter.post('/system/ping', (req, res) => {
  const clientTimestamp =
    typeof req.body?.clientTimestamp === 'number' ? req.body.clientTimestamp : null;
  res.json({
    ok: true,
    message: 'SYNORA Express backend connection verified',
    clientTimestamp,
    serverTimestamp: Date.now(),
  });
});

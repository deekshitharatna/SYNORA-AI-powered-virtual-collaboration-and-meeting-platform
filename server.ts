import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { createServer as createViteServer } from 'vite';
import { startPythonAIService } from './server/config/aiServiceProcess.ts';
import { connectMongoDB } from './server/config/db.ts';
import { aiRouter } from './server/routes/ai.ts';
import { attendanceRouter } from './server/routes/attendance.ts';
import { authRouter, usersRouter } from './server/routes/auth.ts';
import { engagementRouter } from './server/routes/engagement.ts';
import { healthRouter } from './server/routes/health.ts';
import { meetingsRouter } from './server/routes/meetings.ts';
import { moderationRouter } from './server/routes/moderation.ts';
import { pollsQaRouter } from './server/routes/pollsQa.ts';
import { rtcRouter } from './server/routes/rtc.ts';
import { summariesRouter } from './server/routes/summaries.ts';
import { teamsRouter } from './server/routes/teams.ts';
import { initializeSocketServer } from './server/socket/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function bootstrapServer() {
  const app = express();
  const httpServer = http.createServer(app);
  const port = Number(process.env.PORT) || 3000;
  const isProduction = process.env.NODE_ENV === 'production';

  app.set('trust proxy', 1);
  app.use(
    cors({
      origin: true,
      credentials: true,
    }),
  );
  // Allow up to 4MB JSON strictly for in-memory CSV/XLSX bulk-invitation parsing (max 2MB raw file).
  app.use('/api/meetings/invitations/parse', express.json({ limit: '4mb' }));
  app.use('/api/meetings/:code/invitations/parse', express.json({ limit: '4mb' }));
  app.use(express.json({ limit: '1mb' }));

  // Explicitly permit camera, microphone, and display-capture in browser frames
  app.use((_req, res, next) => {
    res.setHeader(
      'Permissions-Policy',
      'camera=*, microphone=*, display-capture=*',
    );
    next();
  });

  // Initialize Socket.IO on the shared HTTP server
  initializeSocketServer(httpServer);

  // Attempt MongoDB connection when MONGODB_URI is provided
  await connectMongoDB();

  // REST API routes
  app.use('/api', healthRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/meetings', meetingsRouter);
  app.use('/api/teams', teamsRouter);
  app.use('/api/rtc', rtcRouter);
  app.use('/api/ai', aiRouter);
  app.use('/api/engagement', engagementRouter);
  app.use('/api/moderation', moderationRouter);
  app.use('/api/summaries', summariesRouter);
  app.use('/api/attendance', attendanceRouter);
  app.use('/api/polls-qa', pollsQaRouter);

  if (!isProduction) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });

    app.use((req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) {
        return next();
      }
      if (!req.path.startsWith('/node_modules/.vite/')) {
        const origSetHeader = res.setHeader.bind(res);
        res.setHeader = ((name: string, value: number | string | readonly string[]) => {
          if (name.toLowerCase() === 'cache-control') {
            return origSetHeader(name, 'no-store, must-revalidate');
          }
          return origSetHeader(name, value);
        }) as typeof res.setHeader;
        origSetHeader('Cache-Control', 'no-store, must-revalidate');
      }
      return vite.middlewares(req, res, next);
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) {
        return next();
      }
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`SYNORA server listening on http://0.0.0.0:${port} (${isProduction ? 'production' : 'development'})`);
    // Launch the optional local Python AI microservice without blocking meeting traffic
    void startPythonAIService();
  });
}

bootstrapServer().catch((err) => {
  console.error('Failed to start SYNORA server:', err);
  process.exit(1);
});

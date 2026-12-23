import crypto from 'node:crypto';
import { Router } from 'express';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';

export const rtcRouter = Router();

interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

function buildIceServers(username: string): IceServerConfig[] {
  const rawStun =
    process.env.WEBRTC_STUN_URLS?.trim() ||
    'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302';

  const stunUrls = rawStun
    .split(',')
    .map((url) => url.trim())
    .filter((url) => url.startsWith('stun:') || url.startsWith('stuns:'));

  const servers: IceServerConfig[] = [];
  if (stunUrls.length > 0) {
    servers.push({ urls: stunUrls });
  }

  const turnUrl = process.env.WEBRTC_TURN_URL?.trim();
  const turnSharedSecret = process.env.WEBRTC_TURN_SHARED_SECRET?.trim();
  const turnStaticUser = process.env.WEBRTC_TURN_USERNAME?.trim();
  const turnStaticCred = process.env.WEBRTC_TURN_CREDENTIAL?.trim();

  if (turnUrl && (turnUrl.startsWith('turn:') || turnUrl.startsWith('turns:'))) {
    if (turnSharedSecret) {
      // Ephemeral TURN REST API credentials (short-lived, bound to authenticated username)
      const ttlSeconds = 3600;
      const unixExpiry = Math.floor(Date.now() / 1000) + ttlSeconds;
      const ephemeralUsername = `${unixExpiry}:${username}`;
      const credential = crypto
        .createHmac('sha1', turnSharedSecret)
        .update(ephemeralUsername)
        .digest('base64');

      servers.push({
        urls: turnUrl,
        username: ephemeralUsername,
        credential,
      });
    } else if (turnStaticUser && turnStaticCred) {
      servers.push({
        urls: turnUrl,
        username: turnStaticUser,
        credential: turnStaticCred,
      });
    }
  }

  return servers;
}

// Protected route: never expose TURN server configuration or credentials publicly
rtcRouter.get('/ice-servers', requireAuth, (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const iceServers = buildIceServers(authUser.username);
  res.json({
    iceServers,
    turnConfigured: iceServers.some((s) =>
      Array.isArray(s.urls)
        ? s.urls.some((u) => u.startsWith('turn:') || u.startsWith('turns:'))
        : s.urls.startsWith('turn:') || s.urls.startsWith('turns:'),
    ),
  });
});

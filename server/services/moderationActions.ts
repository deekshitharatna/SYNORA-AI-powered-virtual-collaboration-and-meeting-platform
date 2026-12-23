import crypto from 'node:crypto';
import { MeetingModel, type IInvitedParticipant, type IMeeting } from '../models/Meeting.ts';
import { UserModel } from '../models/User.ts';
import {
  getModerationSourceLabel,
  normalizeModerationPolicy,
  type ModerationPolicyConfig,
  type ModerationSource,
  type ToxicityPredictionInput,
} from '../../shared/moderationEngine.ts';
import {
  evaluateAndRecordModerationEvent,
  getHostModerationSummary,
  getParticipantRemovalStatus,
  rollbackParticipantRemoval,
  setParticipantRemovalReason,
  type RecordViolationOutcome,
} from './moderationStore.ts';

/**
 * Dependency-injected socket dispatch hooks to avoid circular imports with server/socket/index.ts.
 */
interface ModerationSocketBridge {
  isParticipantInRoom: (meetingCode: string, username: string) => boolean;
  evictParticipantFromMeetingRoom: (meetingCode: string, username: string, reason: string) => void;
  emitToUserInMeeting: (meetingCode: string, username: string, event: string, payload: unknown) => void;
  emitToUserGlobal: (username: string, event: string, payload: unknown) => void;
  emitToHostInMeeting: (meetingCode: string, hostUsername: string, event: string, payload: unknown) => void;
  broadcastToMeeting: (meetingCode: string, event: string, payload: unknown) => void;
}

let bridge: ModerationSocketBridge | null = null;
/** Serializes concurrent automatic removals for the same (meetingCode, username). */
const inFlightRemovals = new Set<string>();

export function registerModerationSocketBridge(hooks: ModerationSocketBridge): void {
  bridge = hooks;
}

export function getModerationSocketBridge(): ModerationSocketBridge | null {
  return bridge;
}

export function getMeetingModerationPolicy(meeting: {
  settings?: IMeeting['settings'] | null;
}): ModerationPolicyConfig {
  return normalizeModerationPolicy(meeting.settings ?? null);
}

function resolveAiServiceBaseUrl(): string {
  const configured = (process.env.AI_SERVICE_URL || '').trim();
  const base = configured || 'http://127.0.0.1:8001';
  return base.replace(/\/+$/, '');
}

function buildInternalHeaders(): Record<string, string> {
  const token = (process.env.AI_SERVICE_INTERNAL_TOKEN || '').trim();
  return {
    'Content-Type': 'application/json',
    'X-Request-Id': crypto.randomUUID(),
    ...(token ? { 'X-SYNORA-AI-Token': token } : {}),
  };
}

/**
 * Server-authoritative moderation processor.
 * Accepts ONLY server-computed toxicity predictions (never client-supplied scores).
 */
export async function applyServerModerationPrediction(params: {
  meetingCode: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  source: ModerationSource;
  sourceId: string;
  prediction: ToxicityPredictionInput;
  /** Skip checking MongoDB again when caller already validated meeting state. */
  meetingDoc?: IMeeting | null;
}): Promise<RecordViolationOutcome | null> {
  const code = params.meetingCode.trim().toLowerCase();
  const meeting = params.meetingDoc ?? (await MeetingModel.findOne({ meetingCode: code }));
  if (!meeting || meeting.status === 'ended') return null;

  if (meeting.settings?.enableToxicityDetection === false) {
    return null;
  }
  if (params.source === 'chat' && meeting.settings?.enableChatToxicity === false) {
    return null;
  }
  if (params.source === 'speech' && meeting.settings?.enableSpokenToxicity === false) {
    return null;
  }

  const policy = getMeetingModerationPolicy(meeting);
  const outcome = evaluateAndRecordModerationEvent({
    meetingCode: code,
    userId: params.userId,
    username: params.username,
    displayName: params.displayName,
    role: params.role,
    source: params.source,
    sourceId: params.sourceId,
    prediction: params.prediction,
    policy,
  });

  if (outcome.duplicate || !outcome.event) {
    if (!outcome.duplicate && params.source === 'speech') {
      console.info(
        `[moderation] meeting=${code} user=${params.username} source=speech stage=decision counts=false skip=${outcome.decision.skipReason ?? 'none'} conf=${outcome.decision.confidence.toFixed(4)} unc=${outcome.decision.uncertainty}`,
      );
    }
    return outcome;
  }

  const { event, snapshot } = outcome;
  const hostUsername = meeting.hostUsername;
  console.info(
    `[moderation] meeting=${code} user=${params.username} host=${hostUsername} source=${event.source} action=${event.action} level=${outcome.warningLevel} count=${snapshot.activeViolationCount}/${policy.violationThreshold} conf=${event.confidence.toFixed(4)} sev=${event.severity} cats=${event.categories.join(',')}`,
  );

  // Handle Level 3 automatic removal (or severe immediate_remove policy) on server
  if (outcome.shouldRemove && params.role !== 'host') {
    const targetUsername = params.username.trim().toLowerCase();
    const removalKey = `${code}:${targetUsername}`;
    if (inFlightRemovals.has(removalKey)) {
      return outcome;
    }

    inFlightRemovals.add(removalKey);
    try {
      const currentlyInRoom = bridge?.isParticipantInRoom(code, targetUsername) ?? false;
      // Re-read latest meeting document if caller passed a stale snapshot to avoid VersionError races
      const freshMeeting = (await MeetingModel.findOne({ meetingCode: code })) ?? meeting;
      const existingInvite = freshMeeting.invitedParticipants.find(
        (p: IInvitedParticipant) => p.username === targetUsername,
      );

      if (currentlyInRoom || existingInvite) {
        const alreadyRevokedInDb = existingInvite?.inviteStatus === 'revoked';
        if (existingInvite) {
          existingInvite.inviteStatus = 'revoked';
        } else {
          const targetUser = await UserModel.findOne({ username: targetUsername }).select('_id');
          freshMeeting.invitedParticipants.push({
            username: targetUsername,
            userId: targetUser?._id,
            inviteStatus: 'revoked',
            invitedAt: new Date(),
          });
        }

        if (!alreadyRevokedInDb) {
          await freshMeeting.save();
        }

        const sourceLabel = getModerationSourceLabel(event.source);
        const removalReason = event.isSevereEscalation
          ? `Removed automatically under meeting safety policy after severe threatening/harmful language in ${sourceLabel} (${event.categoryLabels.join(', ')}). You may request re-entry for host review.`
          : `Removed automatically after ${snapshot.activeViolationCount} confirmed policy violations within ${policy.rollingWindowMinutes} minutes (latest: ${sourceLabel} — ${event.categoryLabels.join(', ')}). You cannot rejoin unless the host approves re-entry.`;

        setParticipantRemovalReason(code, targetUsername, removalReason, true, event.source);
        const removalStatus = getParticipantRemovalStatus({
          meetingCode: code,
          meetingTitle: freshMeeting.title,
          meetingStatus: freshMeeting.status,
          userId: params.userId,
          username: targetUsername,
          isRevokedInDb: true,
          policy,
        });

        // Notify participant privately across active sessions with structured moderation reason & removal status
        bridge?.emitToUserGlobal(targetUsername, 'moderation:removed', {
          meetingCode: code,
          eventId: event.eventId,
          warningLevel: 3,
          activeViolationCount: snapshot.activeViolationCount,
          violationThreshold: policy.violationThreshold,
          rollingWindowMinutes: policy.rollingWindowMinutes,
          source: event.source,
          sourceLabel,
          categories: event.categoryLabels,
          severity: event.severity,
          reason: removalReason,
          timestamp: event.timestampIso,
          removalStatus,
        });

        // Execute existing server-authoritative eviction (emits meeting:revoked, removes socket, cleans up WebRTC)
        bridge?.evictParticipantFromMeetingRoom(code, targetUsername, removalReason);

        // Notify host across active sessions (in-meeting or Dashboard)
        bridge?.emitToUserGlobal(hostUsername, 'moderation:host-alert', {
          meetingCode: code,
          type: 'auto_removed',
          targetUsername,
          targetDisplayName: params.displayName,
          source: event.source,
          sourceLabel,
          categories: event.categoryLabels,
          severity: event.severity,
          activeViolationCount: snapshot.activeViolationCount,
          violationThreshold: policy.violationThreshold,
          eventId: event.eventId,
          message: `@${targetUsername} was automatically removed after ${snapshot.activeViolationCount}/${policy.violationThreshold} confirmed violations (latest: ${sourceLabel}).`,
          timestamp: event.timestampIso,
        });
      } else {
        // Neither in room nor invited; keep state clean without fabricating a removal event
        rollbackParticipantRemoval(code, targetUsername);
      }
    } catch (err) {
      rollbackParticipantRemoval(code, targetUsername);
      console.error('[moderation] Failed to persist automatic removal:', err);
      const sourceLabel = getModerationSourceLabel(event.source);
      bridge?.emitToUserGlobal(hostUsername, 'moderation:host-alert', {
        meetingCode: code,
        type: 'removal_error',
        targetUsername,
        targetDisplayName: params.displayName,
        source: event.source,
        sourceLabel,
        categories: event.categoryLabels,
        severity: event.severity,
        activeViolationCount: snapshot.activeViolationCount,
        violationThreshold: policy.violationThreshold,
        eventId: event.eventId,
        message: `Automatic removal for @${targetUsername} failed to save (${sourceLabel}). Please remove the participant manually or retry.`,
        timestamp: event.timestampIso,
      });
    } finally {
      inFlightRemovals.delete(removalKey);
    }
  } else {
    // Private warning (Level 1 / Level 2 Final Warning / Host-Exempt / Severe Review)
    const isFinal = outcome.isFinalWarning;
    const warningMessage =
      event.action === 'severe_host_review'
        ? `Flagged for immediate host review (${event.categoryLabels.join(', ')}). Automated checks can make mistakes and cannot judge full context or intent.`
        : event.action === 'host_exempt_review'
          ? `Violation threshold reached (${snapshot.activeViolationCount}/${policy.violationThreshold}). Automatic removal is enabled for participants, but the meeting host cannot be automatically removed. To test automatic removal, join with a second non-host participant account.`
          : event.action === 'threshold_reached_review'
            ? `Violation threshold reached (${snapshot.activeViolationCount}/${policy.violationThreshold}). Automatic removal is currently disabled in this meeting's settings; the host has been notified for review.`
            : isFinal
              ? `Final warning (${snapshot.activeViolationCount}/${policy.violationThreshold}): another confirmed violation within ${policy.rollingWindowMinutes} minutes will result in automatic removal from this meeting.`
              : `Private warning (${snapshot.activeViolationCount}/${policy.violationThreshold}): automated check flagged potentially harmful language (${event.categoryLabels.join(', ')}). Repeated violations within ${policy.rollingWindowMinutes} minutes may lead to removal.`;

    const sourceLabel = getModerationSourceLabel(event.source);
    bridge?.emitToUserInMeeting(code, params.username, 'moderation:warning', {
      meetingCode: code,
      eventId: event.eventId,
      source: event.source,
      sourceLabel,
      action: event.action,
      warningLevel: outcome.warningLevel,
      isFinalWarning: isFinal,
      isSevereEscalation: event.isSevereEscalation,
      activeViolationCount: snapshot.activeViolationCount,
      violationThreshold: policy.violationThreshold,
      rollingWindowMinutes: policy.rollingWindowMinutes,
      categories: event.categoryLabels,
      severity: event.severity,
      confidence: event.confidence,
      uncertainty: event.uncertainty,
      message: warningMessage,
      disclaimer:
        'Automated local AI classification can make mistakes and cannot determine intent, sarcasm, or character. You can request a host review.',
      timestamp: event.timestampIso,
    });

    const hostAlertMessage = event.isSevereEscalation
      ? `Severe language flagged for @${params.username} (${sourceLabel}) — host review requested.`
      : event.action === 'host_exempt_review'
        ? `Host @${params.username} reached ${snapshot.activeViolationCount}/${policy.violationThreshold} flags. Automatic removal is enabled for participants, but hosts are exempt.`
        : event.action === 'threshold_reached_review'
          ? `@${params.username} reached ${snapshot.activeViolationCount}/${policy.violationThreshold} flags (${sourceLabel}). Automatic removal is disabled for this meeting; review required.`
          : `@${params.username} received a ${isFinal ? 'final warning' : 'warning'} (${snapshot.activeViolationCount}/${policy.violationThreshold}, ${sourceLabel}).`;

    bridge?.emitToHostInMeeting(code, hostUsername, 'moderation:host-alert', {
      meetingCode: code,
      type: event.isSevereEscalation ? 'severe_review' : event.action,
      targetUsername: params.username,
      targetDisplayName: params.displayName,
      source: event.source,
      sourceLabel,
      categories: event.categoryLabels,
      severity: event.severity,
      activeViolationCount: snapshot.activeViolationCount,
      violationThreshold: policy.violationThreshold,
      eventId: event.eventId,
      message: hostAlertMessage,
      timestamp: event.timestampIso,
    });
  }

  // Push fresh privacy-safe state snapshots
  bridge?.emitToUserInMeeting(code, params.username, 'moderation:state-updated', snapshot);
  const hostSummaryPayload = getHostModerationSummary(code, policy);
  if (outcome.shouldRemove && params.role !== 'host') {
    bridge?.emitToUserGlobal(hostUsername, 'moderation:host-summary', hostSummaryPayload);
  } else {
    bridge?.emitToHostInMeeting(code, hostUsername, 'moderation:host-summary', hostSummaryPayload);
  }

  return outcome;
}

/**
 * Classifies a saved live chat message via the local Python AI microservice
 * strictly on the server (never trusts client-side scores).
 * Runs asynchronously without blocking chat delivery or failing chat if AI is offline.
 */
export async function evaluateSentChatMessageServerSide(params: {
  meetingCode: string;
  messageId: string;
  content: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  voiceModerationOptIn: boolean;
}): Promise<RecordViolationOutcome | null> {
  if (!params.voiceModerationOptIn) return null;

  const code = params.meetingCode.trim().toLowerCase();
  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting || meeting.status === 'ended') return null;
  if (meeting.settings?.enableToxicityDetection === false) return null;
  if (meeting.settings?.enableChatToxicity === false) return null;
  if (meeting.settings?.autoModerationEnabled === false) return null;

  const controller = new AbortController();
  const timeoutMs = Math.max(1500, Number(process.env.AI_SERVICE_MODERATION_TIMEOUT_MS) || 8000);
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const upstream = await fetch(`${resolveAiServiceBaseUrl()}/analyze/toxicity`, {
      method: 'POST',
      headers: buildInternalHeaders(),
      body: JSON.stringify({
        text: params.content,
        channel: 'chat',
      }),
      signal: controller.signal,
    });

    if (!upstream.ok) return null;
    const json = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
    if (!json || json.ok !== true) return null;

    const trimmed = params.content.trim();
    const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;

    return await applyServerModerationPrediction({
      meetingCode: code,
      userId: params.userId,
      username: params.username,
      displayName: params.displayName,
      role: params.role,
      source: 'chat',
      sourceId: params.messageId,
      meetingDoc: meeting,
      prediction: {
        toxicityScore: typeof json.toxicityScore === 'number' ? json.toxicityScore : 0,
        severity: typeof json.severity === 'string' ? json.severity : 'safe',
        flaggedCategories: Array.isArray(json.flaggedCategories)
          ? (json.flaggedCategories as Array<{ id: string; label?: string; score?: number }>)
          : [],
        categoryScores:
          json.categoryScores && typeof json.categoryScores === 'object'
            ? (json.categoryScores as Record<string, number>)
            : {},
        uncertainty:
          json.uncertainty === 'high' || json.uncertainty === 'moderate' || json.uncertainty === 'low'
            ? json.uncertainty
            : 'low',
        language:
          json.language && typeof json.language === 'object'
            ? (json.language as { detected?: string; script?: string; support?: 'full' | 'limited' | 'unsupported' })
            : { support: 'full' },
        needsReview: Boolean(json.needsReview),
        textLength: trimmed.length,
        wordCount,
      },
    });
  } catch {
    // Fail open: chat stays responsive even if local AI service is offline
    return null;
  } finally {
    clearTimeout(timer);
  }
}

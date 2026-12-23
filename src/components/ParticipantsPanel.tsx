import { useMemo, useState } from 'react';
import {
  AudioLines,
  ChevronDown,
  ChevronUp,
  Crown,
  Hand,
  Lock,
  Mic,
  MicOff,
  MonitorUp,
  Radio,
  Search,
  Settings,
  StopCircle,
  Unlock,
  UserPlus,
  Users,
  UserX,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import type { HandRaiseRecord } from '../hooks/useMeetingEngagement';
import type { PeerConnectionSnapshot } from '../hooks/useWebRTC';
import type { MeetingRecord, RoomParticipant } from '../services/apiClient';

interface ParticipantsPanelProps {
  meeting: MeetingRecord;
  viewerRole: 'host' | 'participant';
  participants: RoomParticipant[];
  selfSocketId: string | null;
  peerMap: Map<string, PeerConnectionSnapshot>;
  localAudioEnabled: boolean;
  localVideoEnabled: boolean;
  localScreenSharing: boolean;
  turnConfigured: boolean;
  mediaPermission: string;
  raisedHandQueue: HandRaiseRecord[];
  getHandState: (socketId: string | null) => {
    raised: boolean;
    queuePosition: number | null;
    raisedAt: string | null;
  };
  activeSpeakerSocketId?: string | null;
  reinvitingUsername?: string | null;
  embedded?: boolean;
  roomJoined?: boolean;
  isMeetingLocked?: boolean;
  isLockingMeeting?: boolean;
  onToggleLockMeeting?: () => void;
  onOpenEndMeetingModal?: () => void;
  onClose: () => void;
  onHostRequestMute?: (participant: {
    socketId: string;
    username: string;
    displayName: string;
  }) => void;
  onRequestRemoveParticipant?: (participant: { username: string; displayName: string }) => void;
  onReinviteParticipant?: (username: string) => void;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'SY';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function formatShortTime(iso: string | null): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatConnectionNote(
  isSelf: boolean,
  peer: PeerConnectionSnapshot | undefined,
): { label: string; toneClass: string } | null {
  if (isSelf) return null;
  const state = peer?.connectionState ?? 'connecting';
  switch (state) {
    case 'connected':
      return null;
    case 'connecting':
    case 'new':
      return { label: 'Connecting', toneClass: 'text-[#0284C7]' };
    case 'disconnected':
      return { label: 'Reconnecting', toneClass: 'text-amber-700' };
    case 'failed':
      return { label: 'Failed', toneClass: 'text-rose-700' };
    case 'closed':
      return { label: 'Closed', toneClass: 'text-[#334155]' };
    default:
      return null;
  }
}

export function ParticipantsPanel({
  meeting,
  viewerRole,
  participants,
  selfSocketId,
  peerMap,
  localAudioEnabled,
  localVideoEnabled,
  localScreenSharing,
  turnConfigured,
  mediaPermission,
  raisedHandQueue,
  getHandState,
  activeSpeakerSocketId = null,
  reinvitingUsername = null,
  embedded = false,
  roomJoined = true,
  isMeetingLocked = false,
  isLockingMeeting = false,
  onToggleLockMeeting,
  onOpenEndMeetingModal,
  onClose,
  onHostRequestMute,
  onRequestRemoveParticipant,
  onReinviteParticipant,
}: ParticipantsPanelProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [rosterOpen, setRosterOpen] = useState(true);
  const [hostControlsOpen, setHostControlsOpen] = useState(true);
  const [raisedHandsOpen, setRaisedHandsOpen] = useState(false);
  const [invitesOpen, setInvitesOpen] = useState(false);
  const [showSignalingDetails, setShowSignalingDetails] = useState(false);
  const [hostActionPicker, setHostActionPicker] = useState<'mute' | 'remove' | null>(null);

  const isHostViewer = viewerRole === 'host';

  const sortedParticipants = useMemo(() => {
    return [...participants].sort((a, b) => {
      const aHost = a.role === 'host' ? 0 : 1;
      const bHost = b.role === 'host' ? 0 : 1;
      if (aHost !== bHost) return aHost - bHost;
      const aSelf = a.socketId === selfSocketId ? 0 : 1;
      const bSelf = b.socketId === selfSocketId ? 0 : 1;
      if (aSelf !== bSelf) return aSelf - bSelf;
      return a.displayName.localeCompare(b.displayName);
    });
  }, [participants, selfSocketId]);

  const filteredParticipants = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sortedParticipants;
    return sortedParticipants.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) || p.username.toLowerCase().includes(q),
    );
  }, [sortedParticipants, searchQuery]);

  const manageableParticipants = useMemo(
    () =>
      sortedParticipants.filter((p) => p.socketId !== selfSocketId && p.role !== 'host'),
    [sortedParticipants, selfSocketId],
  );

  const unmutedManageableParticipants = useMemo(
    () =>
      manageableParticipants.filter((p) => {
        const peer = peerMap.get(p.socketId);
        return Boolean(peer?.audioEnabled ?? p.audioEnabled);
      }),
    [manageableParticipants, peerMap],
  );

  const effectiveRaisedHandsOpen = raisedHandsOpen || (isHostViewer && raisedHandQueue.length > 0);

  const bodyContent = (
    <div className="flex-1 min-h-0 flex flex-col bg-[#FFFFFF]">
      {/* Search input */}
      <div className="px-3.5 pt-3 pb-2.5 shrink-0">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search participants..."
            aria-label="Search participants"
            className="w-full rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] pl-8.5 pr-3 py-2 text-xs text-[#0F172A] placeholder:text-[#334155]/75 focus:outline-none focus:border-[#0284C7] focus:bg-[#FFFFFF] transition-colors"
          />
        </div>
      </div>

      {/* Scrollable sections */}
      <div className="flex-1 min-h-0 overflow-y-auto synora-scroll px-3.5 pb-4 space-y-3">
        {/* In Meeting Roster */}
        <section aria-label="In meeting roster">
          <button
            type="button"
            onClick={() => setRosterOpen((prev) => !prev)}
            aria-expanded={rosterOpen}
            className="w-full py-1.5 flex items-center justify-between gap-2 text-xs font-semibold text-[#0F172A] cursor-pointer hover:text-[#0284C7] transition-colors"
          >
            <span className="tabular-nums">In Meeting ({participants.length})</span>
            {rosterOpen ? (
              <ChevronUp className="w-3.5 h-3.5 text-[#334155]" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 text-[#334155]" />
            )}
          </button>

          {rosterOpen && (
            <div className="mt-1 space-y-1">
              {sortedParticipants.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-[#334155] rounded-xl bg-[#FFFFFF] border border-[#E2E8F0]/70">
                  Connecting to participant roster…
                </div>
              ) : filteredParticipants.length === 0 ? (
                <div className="px-3 py-5 text-center text-xs text-[#334155] rounded-xl bg-[#FFFFFF] border border-[#E2E8F0]/70">
                  No participants match “{searchQuery.trim()}”.
                </div>
              ) : (
                filteredParticipants.map((participant) => {
                  const isSelf = participant.socketId === selfSocketId;
                  const peer = peerMap.get(participant.socketId);
                  const micOn = isSelf
                    ? localAudioEnabled
                    : Boolean(peer?.audioEnabled ?? participant.audioEnabled);
                  const camOn = isSelf
                    ? localVideoEnabled
                    : Boolean(peer?.videoEnabled ?? participant.videoEnabled);
                  const isSharing = isSelf
                    ? localScreenSharing
                    : Boolean(peer?.screenShareEnabled ?? participant.screenShareEnabled);
                  const hand = getHandState(participant.socketId);
                  const connNote = formatConnectionNote(isSelf, peer);
                  const isSpeaking = Boolean(
                    activeSpeakerSocketId && activeSpeakerSocketId === participant.socketId && micOn,
                  );

                  return (
                    <div
                      key={participant.socketId}
                      data-participant-row={participant.username}
                      data-roster-hand-raised={hand.raised ? 'true' : 'false'}
                      data-roster-speaking={isSpeaking ? 'true' : 'false'}
                      className={`px-2 py-2 rounded-xl flex items-center justify-between gap-2 transition-colors ${
                        isSpeaking
                          ? 'bg-[#F0F9FF] border border-[#38BDF8]/55'
                          : 'border border-transparent hover:bg-[#FFFFFF]'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div
                          className={`w-8 h-8 rounded-full flex items-center justify-center text-[11px] font-display font-bold shrink-0 ${
                            participant.role === 'host'
                              ? 'bg-gradient-to-br from-[#0284C7] to-[#0F172A] text-white'
                              : 'bg-[#F0F9FF] border border-[#E2E8F0] text-[#0F172A]'
                          }`}
                        >
                          {getInitials(participant.displayName)}
                        </div>

                        <div className="min-w-0">
                          <div className="flex items-center gap-1 text-xs font-medium text-[#0F172A] truncate">
                            <span className="truncate">{participant.displayName}</span>
                            {participant.role === 'host' && (
                              <>
                                {!isSelf && (
                                  <span className="text-[11px] font-normal text-[#334155] shrink-0">
                                    (Host)
                                  </span>
                                )}
                                <Crown
                                  className="w-3 h-3 text-amber-500 shrink-0"
                                  aria-label="Host"
                                />
                              </>
                            )}
                            {isSelf && (
                              <span className="text-[11px] font-normal text-[#334155] shrink-0">
                                (You)
                              </span>
                            )}
                            {hand.raised && (
                              <span
                                title={
                                  hand.queuePosition
                                    ? `Hand raised (#${hand.queuePosition})`
                                    : 'Hand raised'
                                }
                                className="inline-flex items-center gap-0.5 text-amber-600 font-mono text-[10px] font-semibold tabular-nums shrink-0"
                              >
                                <Hand className="w-3.5 h-3.5" />
                              </span>
                            )}
                            {isSpeaking && (
                              <AudioLines
                                className="w-3.5 h-3.5 text-[#0284C7] shrink-0"
                                aria-label="Speaking"
                              />
                            )}
                          </div>

                          {(connNote || isSharing) && (
                            <div className="flex items-center gap-1.5 text-[10px] leading-tight mt-0.5">
                              {isSharing && (
                                <span className="inline-flex items-center gap-0.5 text-[#0284C7] font-medium">
                                  <MonitorUp className="w-2.5 h-2.5" />
                                  <span>Sharing</span>
                                </span>
                              )}
                              {connNote && (
                                <span className={`font-medium ${connNote.toneClass}`}>
                                  {connNote.label}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <span
                          title={
                            micOn
                              ? isSpeaking
                                ? 'Speaking'
                                : 'Microphone on'
                              : 'Microphone muted'
                          }
                          aria-label={micOn ? 'Microphone on' : 'Microphone muted'}
                          data-roster-mic={micOn ? 'on' : 'muted'}
                          className={`inline-flex items-center justify-center w-6 h-6 rounded-md ${
                            micOn
                              ? isSpeaking
                                ? 'text-[#0284C7]'
                                : 'text-[#334155]'
                              : 'text-rose-500'
                          }`}
                        >
                          {micOn ? (
                            <Mic className="w-3.5 h-3.5" />
                          ) : (
                            <MicOff className="w-3.5 h-3.5" />
                          )}
                        </span>

                        <span
                          title={camOn ? 'Camera on' : 'Camera off'}
                          aria-label={camOn ? 'Camera on' : 'Camera off'}
                          data-roster-cam={camOn ? 'on' : 'off'}
                          className={`inline-flex items-center justify-center w-6 h-6 rounded-md ${
                            camOn ? 'text-[#334155]' : 'text-rose-500'
                          }`}
                        >
                          {camOn ? (
                            <Video className="w-3.5 h-3.5" />
                          ) : (
                            <VideoOff className="w-3.5 h-3.5" />
                          )}
                        </span>

                        {isHostViewer && !isSelf && participant.role !== 'host' && (
                          <div className="flex items-center gap-1 ml-0.5 pl-1 border-l border-[#E2E8F0]">
                            {onHostRequestMute && micOn && (
                              <button
                                type="button"
                                data-host-mute-btn={participant.username}
                                title="Ask participant to mute"
                                aria-label={`Ask @${participant.username} to mute`}
                                onClick={() =>
                                  onHostRequestMute({
                                    socketId: participant.socketId,
                                    username: participant.username,
                                    displayName: participant.displayName,
                                  })
                                }
                                className="inline-flex items-center justify-center w-6 h-6 rounded-md border border-amber-200 bg-amber-50/70 hover:bg-amber-100 text-amber-700 transition-colors cursor-pointer"
                              >
                                <MicOff className="w-3 h-3" />
                              </button>
                            )}
                            {onRequestRemoveParticipant && (
                              <button
                                type="button"
                                data-host-remove-btn={participant.username}
                                title="Remove participant from meeting"
                                aria-label={`Remove @${participant.username} from meeting`}
                                onClick={() =>
                                  onRequestRemoveParticipant({
                                    username: participant.username,
                                    displayName: participant.displayName,
                                  })
                                }
                                className="inline-flex items-center justify-center w-6 h-6 rounded-md border border-rose-200 bg-rose-50/70 hover:bg-rose-100 text-rose-600 transition-colors cursor-pointer"
                              >
                                <UserX className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>

        {/* Host-Only 4-Tile Host Controls Grid (matching live room reference) */}
        {isHostViewer && (onToggleLockMeeting || onOpenEndMeetingModal) && (
          <section
            aria-label="Host controls"
            data-host-controls-card
            className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-3 space-y-2.5"
          >
            <button
              type="button"
              onClick={() => setHostControlsOpen((prev) => !prev)}
              aria-expanded={hostControlsOpen}
              className="w-full flex items-center justify-between gap-2 text-xs font-semibold text-[#0F172A] cursor-pointer"
            >
              <span className="inline-flex items-center gap-1.5">
                <Settings className="w-3.5 h-3.5 text-[#0284C7]" />
                <span>Host Controls</span>
              </span>
              {hostControlsOpen ? (
                <ChevronUp className="w-3.5 h-3.5 text-[#334155]" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 text-[#334155]" />
              )}
            </button>

            {hostControlsOpen && (
              <>
                <div className="grid grid-cols-4 gap-1.5">
                  <button
                    type="button"
                    data-lock-meeting-btn
                    disabled={isLockingMeeting || !roomJoined || !onToggleLockMeeting}
                    aria-pressed={isMeetingLocked}
                    aria-label={isMeetingLocked ? 'Unlock meeting' : 'Lock meeting'}
                    onClick={() => onToggleLockMeeting?.()}
                    className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border px-1 py-2.5 text-[10px] font-semibold leading-tight text-center transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                      isMeetingLocked
                        ? 'bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100'
                        : 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A] hover:bg-[#E0F2FE]'
                    }`}
                  >
                    {isMeetingLocked ? (
                      <Lock className="w-4 h-4 shrink-0 text-amber-600" />
                    ) : (
                      <Unlock className="w-4 h-4 shrink-0 text-[#0284C7]" />
                    )}
                    <span>{isMeetingLocked ? 'Unlock Meeting' : 'Lock Meeting'}</span>
                  </button>

                  <button
                    type="button"
                    data-host-mute-picker-btn
                    aria-expanded={hostActionPicker === 'mute'}
                    disabled={!roomJoined || !onHostRequestMute}
                    onClick={() =>
                      setHostActionPicker((prev) => (prev === 'mute' ? null : 'mute'))
                    }
                    className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border px-1 py-2.5 text-[10px] font-semibold leading-tight text-center transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                      hostActionPicker === 'mute'
                        ? 'bg-amber-50 border-amber-300 text-amber-900'
                        : 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                    }`}
                  >
                    <MicOff className="w-4 h-4 shrink-0 text-[#334155]" />
                    <span>Mute Request</span>
                  </button>

                  <button
                    type="button"
                    data-host-remove-picker-btn
                    aria-expanded={hostActionPicker === 'remove'}
                    disabled={!roomJoined || !onRequestRemoveParticipant}
                    onClick={() =>
                      setHostActionPicker((prev) => (prev === 'remove' ? null : 'remove'))
                    }
                    className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border px-1 py-2.5 text-[10px] font-semibold leading-tight text-center transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                      hostActionPicker === 'remove'
                        ? 'bg-rose-50 border-rose-300 text-rose-800'
                        : 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                    }`}
                  >
                    <UserX className="w-4 h-4 shrink-0 text-[#334155]" />
                    <span>Remove</span>
                  </button>

                  <button
                    type="button"
                    data-end-meeting-btn
                    disabled={!roomJoined || !onOpenEndMeetingModal}
                    aria-label="End meeting for everyone"
                    onClick={() => onOpenEndMeetingModal?.()}
                    className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50/90 hover:bg-rose-100 text-rose-700 px-1 py-2.5 text-[10px] font-semibold leading-tight text-center transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <StopCircle className="w-4 h-4 shrink-0 text-rose-600" />
                    <span>End Meeting</span>
                  </button>
                </div>

                {/* Inline picker for Mute Request or Remove */}
                {hostActionPicker === 'mute' && onHostRequestMute && (
                  <div className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-semibold text-[#0F172A]">
                      <span>Ask a participant to mute</span>
                      <button
                        type="button"
                        onClick={() => setHostActionPicker(null)}
                        aria-label="Close mute picker"
                        className="text-[#334155] hover:text-[#0F172A] cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                    {unmutedManageableParticipants.length === 0 ? (
                      <p className="text-[11px] text-[#334155]">
                        No unmuted participants to request right now.
                      </p>
                    ) : (
                      <div className="space-y-1">
                        {unmutedManageableParticipants.map((p) => (
                          <button
                            key={p.socketId}
                            type="button"
                            onClick={() => {
                              onHostRequestMute({
                                socketId: p.socketId,
                                username: p.username,
                                displayName: p.displayName,
                              });
                              setHostActionPicker(null);
                            }}
                            className="w-full px-2 py-1.5 rounded-md hover:bg-amber-50 flex items-center justify-between gap-2 text-left text-xs text-[#0F172A] cursor-pointer transition-colors"
                          >
                            <span className="truncate font-medium">{p.displayName}</span>
                            <span className="text-[10px] font-semibold text-amber-700 shrink-0">
                              Request Mute
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {hostActionPicker === 'remove' && onRequestRemoveParticipant && (
                  <div className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-semibold text-[#0F172A]">
                      <span>Select participant to remove</span>
                      <button
                        type="button"
                        onClick={() => setHostActionPicker(null)}
                        aria-label="Close remove picker"
                        className="text-[#334155] hover:text-[#0F172A] cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                    {manageableParticipants.length === 0 ? (
                      <p className="text-[11px] text-[#334155]">
                        No other participants are currently connected.
                      </p>
                    ) : (
                      <div className="space-y-1">
                        {manageableParticipants.map((p) => (
                          <button
                            key={p.socketId}
                            type="button"
                            onClick={() => {
                              onRequestRemoveParticipant({
                                username: p.username,
                                displayName: p.displayName,
                              });
                              setHostActionPicker(null);
                            }}
                            className="w-full px-2 py-1.5 rounded-md hover:bg-rose-50 flex items-center justify-between gap-2 text-left text-xs text-[#0F172A] cursor-pointer transition-colors"
                          >
                            <span className="truncate font-medium">{p.displayName}</span>
                            <span className="text-[10px] font-semibold text-rose-600 shrink-0">
                              Remove…
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
        )}

        {/* Collapsible Raised Hands Queue */}
        <section
          aria-label="Raised hands queue"
          className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] overflow-hidden"
        >
          <button
            type="button"
            onClick={() => setRaisedHandsOpen((prev) => !prev)}
            aria-expanded={effectiveRaisedHandsOpen}
            className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-xs font-semibold text-[#0F172A] hover:bg-[#FFFFFF] cursor-pointer transition-colors"
          >
            <span className="inline-flex items-center gap-2">
              <Hand className="w-3.5 h-3.5 text-amber-500 shrink-0" />
              <span className="tabular-nums">Raised Hands ({raisedHandQueue.length})</span>
            </span>
            {effectiveRaisedHandsOpen ? (
              <ChevronUp className="w-3.5 h-3.5 text-[#334155]" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 text-[#334155]" />
            )}
          </button>

          {effectiveRaisedHandsOpen && (
            <div
              data-raised-hand-queue
              className="px-3 pb-3 pt-1 border-t border-[#E2E8F0]/80 bg-[#FFFFFF]/60"
            >
              {raisedHandQueue.length === 0 ? (
                <p className="text-[11px] text-[#334155] py-1">No hands raised right now.</p>
              ) : (
                <ol className="space-y-1.5 mt-1">
                  {raisedHandQueue.map((item, idx) => (
                    <li
                      key={item.socketId}
                      data-raised-queue-item={item.username}
                      data-raised-queue-pos={idx + 1}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#FFFFFF] border border-amber-200/80 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono font-semibold text-amber-700 tabular-nums shrink-0">
                          #{idx + 1}
                        </span>
                        <span className="font-medium text-[#0F172A] truncate">
                          {item.displayName}
                          {item.socketId === selfSocketId ? ' (You)' : ''}
                        </span>
                      </div>
                      {item.raisedAt && (
                        <span className="text-[10px] text-[#334155] font-mono tabular-nums shrink-0">
                          {formatShortTime(item.raisedAt)}
                        </span>
                      )}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
        </section>

        {/* Collapsible Re-invite / Invite & Signaling Details */}
        <section
          aria-label="Invites and signaling"
          className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] overflow-hidden"
        >
          <button
            type="button"
            onClick={() => setInvitesOpen((prev) => !prev)}
            aria-expanded={invitesOpen}
            className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-xs font-semibold text-[#0F172A] hover:bg-[#FFFFFF] cursor-pointer transition-colors"
          >
            <span className="inline-flex items-center gap-2">
              <UserPlus className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
              <span>Re-invite / Invite</span>
            </span>
            {invitesOpen ? (
              <ChevronUp className="w-3.5 h-3.5 text-[#334155]" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 text-[#334155]" />
            )}
          </button>

          {invitesOpen && (
            <div className="px-3 pb-3 pt-2.5 border-t border-[#E2E8F0]/80 bg-[#FFFFFF]/60 space-y-2.5 text-[11px]">
              <div>
                <div className="font-semibold text-[#0F172A] mb-1.5">
                  Authorized Invites ({meeting.invitedParticipants.length + 1})
                </div>
                <div className="border border-[#E2E8F0] rounded-lg bg-[#FFFFFF] divide-y divide-[#E2E8F0]">
                  <div className="px-2.5 py-1.5 flex items-center justify-between gap-2">
                    <span className="font-mono text-[#0F172A] truncate">
                      @{meeting.hostUsername}
                    </span>
                    <span className="text-[#0284C7] font-medium shrink-0">Host</span>
                  </div>
                  {meeting.invitedParticipants.length === 0 ? (
                    <div className="px-2.5 py-2 text-[#334155]">
                      No additional users invited yet.
                    </div>
                  ) : (
                    meeting.invitedParticipants.map((p) => (
                      <div
                        key={p.username}
                        className="px-2.5 py-1.5 flex items-center justify-between gap-2"
                      >
                        <span className="font-mono text-[#0F172A] truncate">@{p.username}</span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span
                            className={
                              p.inviteStatus === 'revoked'
                                ? 'text-rose-600 capitalize font-medium'
                                : 'text-[#334155] capitalize'
                            }
                          >
                            {p.inviteStatus}
                          </span>
                          {isHostViewer &&
                            p.inviteStatus === 'revoked' &&
                            onReinviteParticipant && (
                              <button
                                type="button"
                                data-reinvite-btn={p.username}
                                disabled={reinvitingUsername === p.username}
                                onClick={() => onReinviteParticipant(p.username)}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[#38BDF8]/55 bg-[#F0F9FF] hover:bg-[#E0F2FE] text-[#0F172A] font-medium text-[10px] cursor-pointer disabled:opacity-50"
                              >
                                <UserPlus className="w-3 h-3" />
                                <span>
                                  {reinvitingUsername === p.username ? 'Inviting…' : 'Re-invite'}
                                </span>
                              </button>
                            )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Nested signaling details */}
              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => setShowSignalingDetails((prev) => !prev)}
                  aria-expanded={showSignalingDetails}
                  className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#334155] hover:text-[#0F172A] cursor-pointer"
                >
                  <Radio className="w-3 h-3 text-[#0284C7]" />
                  <span>{showSignalingDetails ? 'Hide signaling details' : 'Signaling details'}</span>
                </button>

                {showSignalingDetails && (
                  <div className="mt-2 space-y-2 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] p-2.5 font-mono text-[10px] text-[#334155]">
                    <div className="truncate">
                      Socket: {selfSocketId || 'Pending'} · {turnConfigured ? 'STUN + TURN' : 'STUN'}
                    </div>
                    <div className="capitalize">Permissions: {mediaPermission}</div>
                    <div>
                      AI:{' '}
                      {meeting.settings.enableAttentionAnalytics
                        ? 'Attention On'
                        : 'Attention Off'}{' '}
                      ·{' '}
                      {meeting.settings.enableToxicityDetection
                        ? 'Moderation On'
                        : 'Moderation Off'}
                    </div>
                    {participants.length > 0 && (
                      <div className="pt-1 border-t border-[#E2E8F0] space-y-1">
                        {participants.map((p) => {
                          const isSelf = p.socketId === selfSocketId;
                          const peer = peerMap.get(p.socketId);
                          return (
                            <div
                              key={p.socketId}
                              className="flex items-center justify-between gap-2"
                            >
                              <span className="truncate text-[#0F172A]">@{p.username}</span>
                              <span className="text-[#334155] shrink-0">
                                {isSelf
                                  ? 'local'
                                  : `${peer?.iceConnectionState ?? 'new'} · ${peer?.signalingState ?? 'stable'}`}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );

  if (embedded) {
    return (
      <div aria-label="Meeting participants" className="flex flex-col h-full min-h-0">
        {bodyContent}
      </div>
    );
  }

  return (
    <>
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 z-40 bg-[#0F172A]/30 lg:hidden"
      />
      <aside
        aria-label="Meeting participants"
        className="fixed inset-y-0 right-0 z-50 w-full max-w-sm lg:static lg:z-auto lg:w-auto lg:max-w-none flex flex-col bg-[#FFFFFF] border-l lg:border border-[#E2E8F0] lg:rounded-2xl overflow-hidden h-full"
      >
        <div className="px-4 py-3 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] to-[#FFFFFF] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Users className="w-4 h-4 text-[#0284C7] shrink-0" />
            <h3 className="text-sm font-semibold text-[#0F172A] truncate tabular-nums">
              Participants ({participants.length})
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close participants"
            className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] transition-colors shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        {bodyContent}
      </aside>
    </>
  );
}

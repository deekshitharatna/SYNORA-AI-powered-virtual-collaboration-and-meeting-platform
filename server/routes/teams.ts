import { Router } from 'express';
import mongoose from 'mongoose';
import {
  EMAIL_REGEX,
  USERNAME_REGEX,
  normalizeInviteEmail,
  normalizeInviteUsername,
  type TeamRecord,
} from '../../shared/invitationTypes.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import { TeamModel, type ITeam, type ITeamMember } from '../models/Team.ts';
import { UserModel } from '../models/User.ts';

export const teamsRouter = Router();

function ensureDbConnected(res: import('express').Response): boolean {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({ error: 'MongoDB connection is not active.' });
    return false;
  }
  return true;
}

function getViewerTeamRole(team: ITeam, username: string, appRole?: string): 'owner' | 'admin' | 'member' | null {
  if (team.ownerUsername === username) return 'owner';
  const entry = team.members.find((m) => m.username === username);
  if (entry) return entry.role === 'admin' ? 'admin' : 'member';
  if (appRole === 'admin') return 'admin';
  return null;
}

export function serializeTeamForUser(team: ITeam, viewerUsername: string, appRole?: string): TeamRecord {
  const viewerRole = getViewerTeamRole(team, viewerUsername, appRole) ?? 'member';
  const canManage = viewerRole === 'owner' || viewerRole === 'admin';
  return {
    id: String(team._id),
    name: team.name,
    department: team.department || '',
    description: team.description || '',
    ownerUsername: team.ownerUsername,
    viewerRole,
    canManage,
    memberCount: team.members.length,
    members: team.members.map((m) => ({
      username: m.username,
      displayName: m.displayName,
      role: m.role,
      addedAt: m.addedAt instanceof Date ? m.addedAt.toISOString() : String(m.addedAt),
      addedBy: m.addedBy,
    })),
    createdAt: team.createdAt instanceof Date ? team.createdAt.toISOString() : String(team.createdAt),
    updatedAt: team.updatedAt instanceof Date ? team.updatedAt.toISOString() : String(team.updatedAt),
  };
}

function isValidObjectId(id: string): boolean {
  return mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === id;
}

teamsRouter.use(requireAuth);

// List teams the user owns or belongs to (app admins can view all)
teamsRouter.get('/', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const query =
    authUser.role === 'admin'
      ? {}
      : {
          $or: [
            { ownerUsername: authUser.username },
            { 'members.username': authUser.username },
          ],
        };

  const teams = await TeamModel.find(query).sort({ updatedAt: -1 }).limit(100);
  res.json({
    teams: teams.map((team) => serializeTeamForUser(team, authUser.username, authUser.role)),
  });
});

// Create a new team or department
teamsRouter.post('/', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const body = (req.body ?? {}) as {
    name?: unknown;
    department?: unknown;
    description?: unknown;
    memberUsernames?: unknown;
  };

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const department = typeof body.department === 'string' ? body.department.trim().slice(0, 80) : '';
  const description = typeof body.description === 'string' ? body.description.trim().slice(0, 300) : '';

  if (name.length < 2 || name.length > 80) {
    res.status(400).json({
      error: 'Invalid team name',
      message: 'Team name must be between 2 and 80 characters.',
    });
    return;
  }

  const nameNormalized = name.toLowerCase();
  const duplicate = await TeamModel.exists({
    ownerId: authUser.id,
    nameNormalized,
  });
  if (duplicate) {
    res.status(409).json({
      error: 'Duplicate team',
      message: `You already have a team named "${name}".`,
    });
    return;
  }

  const creator = await UserModel.findById(authUser.id).select('_id username displayName');
  if (!creator) {
    res.status(404).json({ error: 'Account not found.' });
    return;
  }

  const members: ITeamMember[] = [
    {
      userId: creator._id,
      username: creator.username,
      displayName: creator.displayName,
      role: 'admin',
      addedAt: new Date(),
      addedBy: creator.username,
    },
  ];

  const skippedMembers: Array<{ username: string; reason: string }> = [];
  if (Array.isArray(body.memberUsernames) && body.memberUsernames.length > 0) {
    const cleanSet = new Set<string>();
    for (const raw of body.memberUsernames.slice(0, 200)) {
      const normalized = normalizeInviteUsername(raw);
      if (!normalized || normalized === creator.username) continue;
      if (!USERNAME_REGEX.test(normalized)) {
        skippedMembers.push({ username: normalized, reason: 'Invalid username format.' });
        continue;
      }
      cleanSet.add(normalized);
    }

    if (cleanSet.size > 0) {
      const foundUsers = await UserModel.find({
        username: { $in: Array.from(cleanSet) },
      })
        .select('_id username displayName')
        .lean();
      const foundMap = new Map(foundUsers.map((u) => [u.username.toLowerCase(), u]));
      for (const uname of cleanSet) {
        const user = foundMap.get(uname);
        if (!user) {
          skippedMembers.push({ username: uname, reason: 'Registered account not found.' });
          continue;
        }
        members.push({
          userId: user._id as mongoose.Types.ObjectId,
          username: user.username,
          displayName: user.displayName,
          role: 'member',
          addedAt: new Date(),
          addedBy: creator.username,
        });
      }
    }
  }

  const team = await TeamModel.create({
    name,
    nameNormalized,
    department,
    description,
    ownerId: creator._id,
    ownerUsername: creator.username,
    members,
  });

  res.status(201).json({
    team: serializeTeamForUser(team, authUser.username, authUser.role),
    skippedMembers,
  });
});

// Get a single team (authorized owner, member, or app admin only)
teamsRouter.get('/:teamId', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const teamId = String(req.params.teamId || '').trim();
  if (!isValidObjectId(teamId)) {
    res.status(400).json({ error: 'Invalid team ID.' });
    return;
  }

  const team = await TeamModel.findById(teamId);
  if (!team) {
    res.status(404).json({ error: 'Team not found.' });
    return;
  }

  const viewerRole = getViewerTeamRole(team, authUser.username, authUser.role);
  if (!viewerRole) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'You do not have permission to view this team.',
    });
    return;
  }

  res.json({
    team: serializeTeamForUser(team, authUser.username, authUser.role),
  });
});

// Update team metadata (owner or team/app admin only)
teamsRouter.patch('/:teamId', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const teamId = String(req.params.teamId || '').trim();
  if (!isValidObjectId(teamId)) {
    res.status(400).json({ error: 'Invalid team ID.' });
    return;
  }

  const team = await TeamModel.findById(teamId);
  if (!team) {
    res.status(404).json({ error: 'Team not found.' });
    return;
  }

  const viewerRole = getViewerTeamRole(team, authUser.username, authUser.role);
  if (viewerRole !== 'owner' && viewerRole !== 'admin') {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only team owners or admins can update team details.',
    });
    return;
  }

  const body = (req.body ?? {}) as {
    name?: unknown;
    department?: unknown;
    description?: unknown;
  };

  if (typeof body.name === 'string') {
    const cleanName = body.name.trim();
    if (cleanName.length < 2 || cleanName.length > 80) {
      res.status(400).json({ error: 'Team name must be between 2 and 80 characters.' });
      return;
    }
    const nextNormalized = cleanName.toLowerCase();
    if (nextNormalized !== team.nameNormalized) {
      const conflict = await TeamModel.exists({
        _id: { $ne: team._id },
        ownerId: team.ownerId,
        nameNormalized: nextNormalized,
      });
      if (conflict) {
        res.status(409).json({ error: `A team named "${cleanName}" already exists.` });
        return;
      }
      team.name = cleanName;
      team.nameNormalized = nextNormalized;
    }
  }

  if (typeof body.department === 'string') {
    team.department = body.department.trim().slice(0, 80);
  }
  if (typeof body.description === 'string') {
    team.description = body.description.trim().slice(0, 300);
  }

  await team.save();
  res.json({
    team: serializeTeamForUser(team, authUser.username, authUser.role),
  });
});

// Delete a team (owner or app admin only)
teamsRouter.delete('/:teamId', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const teamId = String(req.params.teamId || '').trim();
  if (!isValidObjectId(teamId)) {
    res.status(400).json({ error: 'Invalid team ID.' });
    return;
  }

  const team = await TeamModel.findById(teamId);
  if (!team) {
    res.status(404).json({ error: 'Team not found.' });
    return;
  }

  if (team.ownerUsername !== authUser.username && authUser.role !== 'admin') {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the team owner can delete this team.',
    });
    return;
  }

  await TeamModel.deleteOne({ _id: team._id });
  res.json({ deleted: true, id: teamId });
});

// Add one or more existing registered users to a team (owner or team/app admin only)
teamsRouter.post('/:teamId/members', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const teamId = String(req.params.teamId || '').trim();
  if (!isValidObjectId(teamId)) {
    res.status(400).json({ error: 'Invalid team ID.' });
    return;
  }

  const team = await TeamModel.findById(teamId);
  if (!team) {
    res.status(404).json({ error: 'Team not found.' });
    return;
  }

  const viewerRole = getViewerTeamRole(team, authUser.username, authUser.role);
  if (viewerRole !== 'owner' && viewerRole !== 'admin') {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only team owners or admins can assign members.',
    });
    return;
  }

  const body = (req.body ?? {}) as {
    identifier?: unknown;
    username?: unknown;
    identifiers?: unknown;
    role?: unknown;
  };
  const assignRole: 'admin' | 'member' =
    body.role === 'admin' && (viewerRole === 'owner' || authUser.role === 'admin')
      ? 'admin'
      : 'member';

  const rawList: string[] = [];
  if (Array.isArray(body.identifiers)) {
    for (const item of body.identifiers.slice(0, 100)) {
      if (typeof item === 'string' && item.trim()) rawList.push(item.trim());
    }
  } else if (typeof body.identifier === 'string' && body.identifier.trim()) {
    rawList.push(body.identifier.trim());
  } else if (typeof body.username === 'string' && body.username.trim()) {
    rawList.push(body.username.trim());
  }

  if (rawList.length === 0) {
    res.status(400).json({ error: 'Provide at least one registered username or email.' });
    return;
  }

  const existingSet = new Set(team.members.map((m: ITeamMember) => m.username.toLowerCase()));
  const added: Array<{ username: string; displayName: string; role: 'admin' | 'member' }> = [];
  const skipped: Array<{ input: string; reason: string }> = [];

  for (const raw of rawList) {
    const asEmail = raw.includes('@') && !raw.startsWith('@');
    let user = null;
    if (asEmail) {
      const email = normalizeInviteEmail(raw);
      if (!EMAIL_REGEX.test(email)) {
        skipped.push({ input: raw, reason: 'Invalid email format.' });
        continue;
      }
      user = await UserModel.findOne({ email }).select('_id username displayName');
      if (!user) {
        skipped.push({ input: raw, reason: `No registered account found for "${email}".` });
        continue;
      }
    } else {
      const username = normalizeInviteUsername(raw);
      if (!USERNAME_REGEX.test(username)) {
        skipped.push({ input: raw, reason: 'Invalid username format.' });
        continue;
      }
      user = await UserModel.findOne({ username }).select('_id username displayName');
      if (!user) {
        skipped.push({ input: raw, reason: `No registered account found for "@${username}".` });
        continue;
      }
    }

    const uname = user.username.toLowerCase();
    if (existingSet.has(uname)) {
      skipped.push({ input: raw, reason: `@${uname} is already a member of this team.` });
      continue;
    }

    existingSet.add(uname);
    team.members.push({
      userId: user._id,
      username: uname,
      displayName: user.displayName,
      role: assignRole,
      addedAt: new Date(),
      addedBy: authUser.username,
    });
    added.push({ username: uname, displayName: user.displayName, role: assignRole });
  }

  if (added.length > 0) {
    await team.save();
  }

  // Return 404/409 for single-member calls that added nothing so inline UI shows clear error
  if (rawList.length === 1 && added.length === 0) {
    const reason = skipped[0]?.reason || 'Unable to add member.';
    const status = reason.includes('already a member') ? 409 : reason.includes('No registered') ? 404 : 400;
    res.status(status).json({ error: reason, message: reason });
    return;
  }

  res.json({
    team: serializeTeamForUser(team, authUser.username, authUser.role),
    added,
    skipped,
  });
});

// Remove a member from a team (owner/admin, or self-leave for non-owner)
teamsRouter.delete('/:teamId/members/:username', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const teamId = String(req.params.teamId || '').trim();
  const targetUsername = normalizeInviteUsername(req.params.username);

  if (!isValidObjectId(teamId)) {
    res.status(400).json({ error: 'Invalid team ID.' });
    return;
  }

  const team = await TeamModel.findById(teamId);
  if (!team) {
    res.status(404).json({ error: 'Team not found.' });
    return;
  }

  const viewerRole = getViewerTeamRole(team, authUser.username, authUser.role);
  const isSelf = targetUsername === authUser.username;
  if (!viewerRole || (!isSelf && viewerRole !== 'owner' && viewerRole !== 'admin')) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'You do not have permission to remove this member.',
    });
    return;
  }

  if (targetUsername === team.ownerUsername) {
    res.status(400).json({
      error: 'Cannot remove owner',
      message: 'The team owner cannot be removed. Delete the team instead.',
    });
    return;
  }

  const prevLength = team.members.length;
  team.members = team.members.filter((m: ITeamMember) => m.username !== targetUsername);
  if (team.members.length === prevLength) {
    res.status(404).json({ error: `@${targetUsername} is not a member of this team.` });
    return;
  }

  await team.save();
  res.json({
    team: serializeTeamForUser(team, authUser.username, authUser.role),
  });
});

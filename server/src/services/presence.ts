// ============================================
// In-memory presence tracking service
// ============================================

export interface UserPresence {
  userId: string;
  userName: string;
  userAvatar?: string;
  workspaceId: string;
  status: 'online' | 'idle' | 'offline';
  currentPage: string;
  currentPageLabel?: string;
  lastSeen: string; // ISO timestamp
  connectedAt: string;
}

const presenceMap = new Map<string, UserPresence>();

const IDLE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const REMOVE_THRESHOLD_MS = 15 * 60 * 1000; // 15 minutes

// Cleanup stale entries periodically
setInterval(() => {
  const now = Date.now();
  for (const [userId, presence] of presenceMap) {
    const elapsed = now - new Date(presence.lastSeen).getTime();
    if (elapsed >= REMOVE_THRESHOLD_MS) {
      presenceMap.delete(userId);
    } else if (elapsed >= IDLE_THRESHOLD_MS && presence.status === 'online') {
      presence.status = 'idle';
    }
  }
}, 30_000).unref(); // never the reason a process stays alive (a test that only imports the routes)

export function setPresence(userId: string, data: Partial<UserPresence>): void {
  const existing = presenceMap.get(userId);
  const now = new Date().toISOString();

  if (existing) {
    Object.assign(existing, data, { lastSeen: now, status: 'online' });
  } else {
    presenceMap.set(userId, {
      userId,
      userName: data.userName || 'Unknown',
      userAvatar: data.userAvatar,
      workspaceId: data.workspaceId || '',
      status: 'online',
      currentPage: data.currentPage || '/',
      currentPageLabel: data.currentPageLabel,
      lastSeen: now,
      connectedAt: now,
    });
  }
}

export function removePresence(userId: string): void {
  presenceMap.delete(userId);
}

export function getWorkspacePresence(workspaceId: string): UserPresence[] {
  const now = Date.now();
  const result: UserPresence[] = [];

  for (const presence of presenceMap.values()) {
    if (presence.workspaceId !== workspaceId) continue;

    // Update idle status on read
    const elapsed = now - new Date(presence.lastSeen).getTime();
    if (elapsed >= REMOVE_THRESHOLD_MS) {
      presenceMap.delete(presence.userId);
      continue;
    }
    if (elapsed >= IDLE_THRESHOLD_MS) {
      presence.status = 'idle';
    }

    result.push({ ...presence });
  }

  // Sort: online first, then idle
  result.sort((a, b) => {
    if (a.status === b.status) return 0;
    return a.status === 'online' ? -1 : 1;
  });

  return result;
}

/** The project a page names (`project:<id>`, what the app sends while a project is open), if any. */
export function projectOfPage(page: string | undefined): string | null {
  const match = /^project:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(page ?? '');
  return match ? match[1].toLowerCase() : null;
}

/**
 * The presence list as `viewerId` may see it: a user's page in a project is shown
 * (with the project's name, `currentPageLabel`) only to a member of that project; to anybody else
 * in the workspace it is `currentPage: "workspace"`, with no label, so the project's id and name
 * never reach someone who is not in it. `members`: the members of each project the list names
 * (`presenceMembers`). The viewer's own entry is as it is.
 */
export function presenceFor(list: UserPresence[], members: Map<string, Set<string>>, viewerId: string): UserPresence[] {
  return list.map((entry) => {
    if (entry.userId === viewerId) return entry;
    const projectId = projectOfPage(entry.currentPage);
    if (!projectId || members.get(projectId)?.has(viewerId)) return entry;
    const { currentPageLabel: _label, ...rest } = entry;
    return { ...rest, currentPage: 'workspace' };
  });
}

export function getOnlineCount(workspaceId: string): number {
  return getWorkspacePresence(workspaceId).filter(
    (p) => p.status === 'online',
  ).length;
}

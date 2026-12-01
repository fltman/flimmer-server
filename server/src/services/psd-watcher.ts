import fs from 'fs';
import path from 'path';
import { broadcastToWorkspace } from './ws-broadcast.js';
import { uploadsDir } from '../lib/paths.js';

const WATCH_DIR = process.env.PSD_LINK_DIR || uploadsDir('psd-link');
const SUPPORTED_EXTS = new Set(['.psd', '.png', '.jpg', '.jpeg', '.tif', '.tiff']);

/**
 * Tracks which workspace each nodeId belongs to, so we can broadcast
 * file changes to the correct workspace.
 */
const nodeWorkspaceMap = new Map<string, string>();

/** Track file modification times to detect real changes */
const fileMtimes = new Map<string, number>();

let watcherActive = false;
let pollInterval: ReturnType<typeof setInterval> | null = null;

/**
 * Ensure the watch directory exists and start polling for changes.
 * Uses fs.watch with a polling fallback for broad compatibility.
 */
export function startPsdWatcher() {
  // Create directory if it doesn't exist
  fs.mkdirSync(WATCH_DIR, { recursive: true });

  // Initial scan of existing files
  scanDirectory();

  // Poll every 1 second for changes (works reliably across all platforms,
  // unlike fs.watch which has quirks with network drives, Docker volumes, etc.)
  pollInterval = setInterval(() => {
    scanDirectory();
  }, 1000);

  watcherActive = true;
  console.log(`PSD watcher active on: ${WATCH_DIR}`);
}

export function stopPsdWatcher() {
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
  watcherActive = false;
}

function scanDirectory() {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(WATCH_DIR, { withFileTypes: true });
  } catch {
    return;
  }

  const currentFiles = new Set<string>();

  for (const entry of entries) {
    if (!entry.isFile()) continue;

    const ext = path.extname(entry.name).toLowerCase();
    if (!SUPPORTED_EXTS.has(ext)) continue;

    const fullPath = path.join(WATCH_DIR, entry.name);
    currentFiles.add(entry.name);

    try {
      const stat = fs.statSync(fullPath);
      const mtime = stat.mtimeMs;
      const previousMtime = fileMtimes.get(entry.name);

      if (previousMtime === undefined) {
        // New file - just register it, don't broadcast (it was just created by us)
        fileMtimes.set(entry.name, mtime);
      } else if (mtime !== previousMtime) {
        // File changed externally (e.g. saved from Photoshop)
        fileMtimes.set(entry.name, mtime);
        handleFileChanged(entry.name);
      }
    } catch {
      // File may have been deleted between readdir and stat
    }
  }

  // Clean up deleted files
  for (const [name] of fileMtimes) {
    if (!currentFiles.has(name)) {
      fileMtimes.delete(name);
    }
  }
}

function handleFileChanged(filename: string) {
  const ext = path.extname(filename);
  const nodeId = path.basename(filename, ext);
  const workspaceId = nodeWorkspaceMap.get(nodeId);

  if (!workspaceId) {
    console.log(`PSD watcher: changed file ${filename} has no linked workspace, skipping broadcast`);
    return;
  }

  // Build a URL the frontend can use to fetch the updated image.
  // Add a cache-busting timestamp so the browser re-fetches.
  const url = `/uploads/psd-link/${filename}?t=${Date.now()}`;

  console.log(`PSD watcher: broadcasting update for node ${nodeId}`);

  broadcastToWorkspace(workspaceId, {
    type: 'psd-link:updated',
    payload: {
      nodeId,
      url,
      filename,
      timestamp: new Date().toISOString(),
    },
  });
}

// ── Public helpers used by the routes ──

export function registerNodeWorkspace(nodeId: string, workspaceId: string) {
  nodeWorkspaceMap.set(nodeId, workspaceId);
}

export function unregisterNode(nodeId: string) {
  nodeWorkspaceMap.delete(nodeId);
}

export function getWatchDir() {
  return WATCH_DIR;
}

export function isWatcherActive() {
  return watcherActive;
}

export function getLinkedFiles(): { nodeId: string; filename: string; workspaceId: string }[] {
  const results: { nodeId: string; filename: string; workspaceId: string }[] = [];

  for (const [nodeId, workspaceId] of nodeWorkspaceMap) {
    // Find the actual file on disk
    let entries: string[];
    try {
      entries = fs.readdirSync(WATCH_DIR);
    } catch {
      continue;
    }

    const match = entries.find((f) => {
      const ext = path.extname(f);
      return path.basename(f, ext) === nodeId;
    });

    if (match) {
      results.push({ nodeId, filename: match, workspaceId });
    }
  }

  return results;
}

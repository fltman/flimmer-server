import { missingAssetIds, stateOf, type MissingAsset, type MissingState } from '../services/missing-media.js';
import { MISSING_MEDIA_HEADER, MISSING_SHOTS_HEADER } from '../services/export-preflight.js';
import { Router } from 'express';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import { jsPDF } from 'jspdf';
import { db } from '../db/index.js';
import { projects, stories, scenes, shots, workspaces, takes, assets } from '../db/schema.js';
import { activeScenesWith, activeShotsWith, activeStoriesWith } from '../db/active.js';
import { requireAuth } from '../middleware/auth.js';
import { loadMediaBytes } from '../services/safe-media.js';
import { sortShots } from '../lib/shot-order.js';
import { posterTake } from '../lib/timeline-export.js';
import { declareBody } from '../lib/strict-body.js';

import { fail } from '../lib/http-errors.js';
import { mediaCaller, StoredMediaGate } from '../lib/own-media.js';
/** Under a frame whose file the server no longer has. */
export const MISSING_FRAME_LINE: Record<MissingState, string> = {
  thumbnailOnly: 'Original file no longer on the server',
  gone: 'File no longer on the server',
};
/** Under a frame whose stored picture is not one of the requesting user's files: never read. */
export const SKIPPED_FRAME_LINE = 'Picture left out: not one of your files';
/** The header that counts them. */
export const SKIPPED_MEDIA_HEADER = 'X-Flimmer-Skipped-Media';
/** On the cover. */
export const missingCoverLine = (shots: number, total: number) =>
  `${shots} of ${total} shot${total !== 1 ? 's' : ''} use${shots === 1 ? 's' : ''} a file that is no longer on the server (marked under the frame)`;

const router = Router();
router.use(requireAuth);

const exportSchema = z.object({
  title: z.string().optional(),
  includeDialogue: z.boolean().optional().default(true),
  includeShotDetails: z.boolean().optional().default(true),
  columns: z.number().min(2).max(3).optional().default(2),
  sceneIds: z.array(z.string()).optional(),
});

// Status label mapping
const STATUS_LABELS: Record<string, string> = {
  none: 'Draft',
  in_progress: 'In Progress',
  needs_review: 'Review',
  approved: 'Approved',
  done: 'Done',
};

// Status colors (RGB)
const STATUS_COLORS: Record<string, [number, number, number]> = {
  none: [100, 100, 110],
  in_progress: [40, 80, 160],
  needs_review: [160, 130, 30],
  approved: [30, 140, 60],
  done: [20, 120, 50],
};

async function fetchImageAsBase64(url: string, gate: StoredMediaGate): Promise<string | null> {
  // Reads /uploads from disk (relative URLs used to come out blank), only a file of the user's own.
  const media = await loadMediaBytes(url, gate);
  return media ? `data:${media.contentType};base64,${media.data.toString('base64')}` : null;
}

declareBody('POST', '/projects/:projectId/storyboard/pdf', exportSchema);
router.post('/projects/:projectId/storyboard/pdf', async (req, res) => {
  try {
    const { projectId } = req.params;
    const body = exportSchema.parse(req.body);
    const { title, includeDialogue, includeShotDetails, columns } = body;

    // Fetch project with full hierarchy
    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
      with: {
        workspace: true,
        stories: {
          where: activeStoriesWith,
          with: {
            scenes: {
              where: activeScenesWith,
              with: {
                shots: {
                  where: activeShotsWith,
                  orderBy: (s: any, { asc }: any) => [asc(s.sortOrder)],
                  with: {
                    takes: {
                      with: { asset: true },
                    },
                    clips: { columns: { id: true, sortOrder: true } },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!project) {
      fail(res, 404, 'not_found', 'Project not found', { what: 'project' });
      return;
    }

    // Collect all scenes across stories, optionally filtered
    type SceneWithShots = {
      id: string;
      name: string;
      description?: string | null;
      sortOrder: number;
      shots: {
        id: string;
        name: string;
        description?: string | null;
        dialogue?: string | null;
        status: string;
        shotType?: string | null;
        cameraMovement?: string | null;
        duration?: number | null;
        sortOrder: number;
        takes: { id: string; clipId: string | null; version: number; isSelected: boolean; asset: { url: string; thumbnailUrl?: string | null } }[];
        clips: { id: string; sortOrder: number }[];
      }[];
    };

    const allScenes: SceneWithShots[] = [];
    for (const story of (project as any).stories) {
      for (const scene of story.scenes) {
        if (body.sceneIds && body.sceneIds.length > 0 && !body.sceneIds.includes(scene.id)) {
          continue;
        }
        // Shots in the one shot order (ties in sortOrder by name, then id), as the timeline.
        allScenes.push({ ...scene, shots: sortShots(scene.shots) });
      }
    }

    if (allScenes.length === 0) {
      fail(res, 400, 'no_scenes', 'No scenes found to export');
      return;
    }

    // Pre-fetch thumbnails for all shots
    const thumbnailMap = new Map<string, string | null>();
    // Shots whose picture is a file the server no longer has (services/missing-media.ts): the
    // frame says so under the picture, and the cover says how many. Never a silent "No image".
    const missingAssets = await missingAssetIds().catch(() => new Map<string, MissingAsset>());
    const missingByShot = new Map<string, MissingState>();
    // The stored pictures, for the user who asks: whose they are, in one lookup.
    const gate = await StoredMediaGate.of(mediaCaller(req), allScenes, [...missingAssets.values()]);
    const skippedShots = new Set<string>();
    for (const scene of allScenes) {
      for (const shot of scene.shots) {
        // The picture the film shows first in the shot (the same choice as the render).
        const selectedTake = posterTake(shot.takes, shot.clips);
        if (selectedTake?.asset) {
          const gone = missingAssets.get((selectedTake.asset as { id?: string }).id ?? '');
          if (gone) missingByShot.set(shot.id, stateOf(gone.hasThumbnail));
          // Nothing left: nothing is fetched. The thumbnail left: that is the picture.
          const imgUrl = gone ? gone.thumbnailUrl : selectedTake.asset.thumbnailUrl || selectedTake.asset.url;
          const data = imgUrl ? await fetchImageAsBase64(imgUrl, gate) : null;
          if (imgUrl && gate.skipped.has(imgUrl)) skippedShots.add(shot.id);
          thumbnailMap.set(shot.id, data);
        }
      }
    }
    if (missingByShot.size > 0) {
      res.setHeader(MISSING_MEDIA_HEADER, String(missingByShot.size));
      res.setHeader(MISSING_SHOTS_HEADER, String(missingByShot.size));
    }
    if (skippedShots.size > 0) res.setHeader(SKIPPED_MEDIA_HEADER, String(skippedShots.size));

    // =============================================
    // Generate PDF
    // =============================================
    const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    const pageW = pdf.internal.pageSize.getWidth();
    const pageH = pdf.internal.pageSize.getHeight();
    const margin = 12;
    const contentW = pageW - margin * 2;

    const pdfTitle = title || project.name;
    const workspaceName = (project as any).workspace?.name || '';
    const dateStr = new Date().toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    // ----- Cover Page -----
    // Background
    pdf.setFillColor(24, 24, 28);
    pdf.rect(0, 0, pageW, pageH, 'F');

    // Accent line
    pdf.setFillColor(120, 80, 255);
    pdf.rect(0, pageH * 0.38, pageW, 1.5, 'F');

    // Title
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(36);
    pdf.setTextColor(255, 255, 255);
    pdf.text(pdfTitle, pageW / 2, pageH * 0.45, { align: 'center' });

    // Subtitle
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(14);
    pdf.setTextColor(160, 160, 170);
    pdf.text('Storyboard', pageW / 2, pageH * 0.52, { align: 'center' });

    // Workspace & date
    pdf.setFontSize(11);
    pdf.setTextColor(120, 120, 130);
    if (workspaceName) {
      pdf.text(workspaceName, pageW / 2, pageH * 0.62, { align: 'center' });
    }
    pdf.text(dateStr, pageW / 2, pageH * 0.67, { align: 'center' });

    // Scene count
    pdf.setFontSize(10);
    pdf.setTextColor(100, 100, 110);
    const totalShots = allScenes.reduce((sum, s) => sum + s.shots.length, 0);
    pdf.text(
      `${allScenes.length} scene${allScenes.length !== 1 ? 's' : ''} / ${totalShots} shot${totalShots !== 1 ? 's' : ''}`,
      pageW / 2,
      pageH * 0.72,
      { align: 'center' },
    );
    // What the storyboard is missing, on its first page.
    if (missingByShot.size > 0) {
      pdf.setTextColor(255, 170, 60);
      pdf.text(missingCoverLine(missingByShot.size, totalShots), pageW / 2, pageH * 0.78, { align: 'center' });
    }

    // ----- Content Pages -----
    let curY = margin;
    let pageNum = 1;

    const addFooter = () => {
      pdf.setFillColor(30, 30, 34);
      pdf.rect(0, pageH - 8, pageW, 8, 'F');
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(7);
      pdf.setTextColor(100, 100, 110);
      pdf.text(pdfTitle, margin, pageH - 3);
      pdf.text(`Page ${pageNum}`, pageW - margin, pageH - 3, { align: 'right' });
    };

    const newPage = () => {
      addFooter();
      pdf.addPage('a4', 'landscape');
      pageNum++;
      curY = margin;
      // Page background
      pdf.setFillColor(30, 30, 34);
      pdf.rect(0, 0, pageW, pageH, 'F');
    };

    // Helper: word-wrap text and return lines
    const wrapText = (text: string, maxWidth: number, fontSize: number): string[] => {
      pdf.setFontSize(fontSize);
      return pdf.splitTextToSize(text, maxWidth);
    };

    // Shot card dimensions
    const colGap = 4;
    const cardW = (contentW - colGap * (columns - 1)) / columns;
    const thumbH = cardW * 9 / 16; // 16:9 aspect ratio
    const cardPadding = 3;

    for (const scene of allScenes) {
      // Start new page for each scene
      newPage();

      // Scene header bar
      pdf.setFillColor(40, 40, 48);
      pdf.roundedRect(margin, curY, contentW, 10, 2, 2, 'F');
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(12);
      pdf.setTextColor(255, 255, 255);
      pdf.text(scene.name, margin + 4, curY + 7);

      if (scene.description) {
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(8);
        pdf.setTextColor(160, 160, 170);
        const descMaxW = contentW - 80;
        const truncDesc = scene.description.length > 100
          ? scene.description.slice(0, 100) + '...'
          : scene.description;
        pdf.text(truncDesc, margin + contentW - 4, curY + 7, { align: 'right' });
      }

      curY += 14;

      // Render shots in grid
      const shotsInScene = scene.shots;
      for (let i = 0; i < shotsInScene.length; i++) {
        const col = i % columns;
        const shot = shotsInScene[i];

        // Calculate card height dynamically
        let cardTextH = 8; // shot name row
        if (shot.description && (includeShotDetails || includeDialogue)) {
          const descLines = wrapText(shot.description, cardW - cardPadding * 2 - 2, 7);
          cardTextH += Math.min(descLines.length, 3) * 3 + 1;
        }
        if (includeDialogue && shot.dialogue) {
          const diagLines = wrapText(shot.dialogue, cardW - cardPadding * 2 - 8, 7);
          cardTextH += Math.min(diagLines.length, 3) * 3 + 2;
        }
        if (includeShotDetails && (shot.shotType || shot.cameraMovement)) {
          cardTextH += 5;
        }
        const cardH = thumbH + cardTextH + cardPadding * 2;

        // Check if we need a new page (at start of a new row)
        if (col === 0 && curY + cardH > pageH - 14) {
          newPage();
          // Re-draw scene header for continuation
          pdf.setFillColor(40, 40, 48);
          pdf.roundedRect(margin, curY, contentW, 8, 2, 2, 'F');
          pdf.setFont('helvetica', 'bold');
          pdf.setFontSize(9);
          pdf.setTextColor(200, 200, 210);
          pdf.text(`${scene.name} (cont.)`, margin + 4, curY + 5.5);
          curY += 12;
        }

        const cardX = margin + col * (cardW + colGap);
        const cardY = curY;

        // Card background
        pdf.setFillColor(42, 42, 50);
        pdf.roundedRect(cardX, cardY, cardW, cardH, 1.5, 1.5, 'F');

        // Card border
        pdf.setDrawColor(60, 60, 70);
        pdf.setLineWidth(0.3);
        pdf.roundedRect(cardX, cardY, cardW, cardH, 1.5, 1.5, 'S');

        // Thumbnail area
        pdf.setFillColor(32, 32, 38);
        pdf.rect(cardX + 0.5, cardY + 0.5, cardW - 1, thumbH, 'F');

        const thumbData = thumbnailMap.get(shot.id);
        if (thumbData) {
          try {
            pdf.addImage(thumbData, cardX + 0.5, cardY + 0.5, cardW - 1, thumbH);
          } catch {
            // Image failed, show placeholder
            pdf.setFontSize(7);
            pdf.setTextColor(80, 80, 90);
            pdf.text('Image unavailable', cardX + cardW / 2, cardY + thumbH / 2, { align: 'center' });
          }
        } else {
          pdf.setFontSize(7);
          pdf.setTextColor(80, 80, 90);
          pdf.text('No image', cardX + cardW / 2, cardY + thumbH / 2, { align: 'center' });
        }
        // A line under the frame of a shot whose file is gone, or not the user's (never read).
        const goneState = missingByShot.get(shot.id);
        const frameLine = skippedShots.has(shot.id) ? SKIPPED_FRAME_LINE : goneState ? MISSING_FRAME_LINE[goneState] : null;
        if (frameLine) {
          pdf.setFillColor(0, 0, 0);
          pdf.rect(cardX + 0.5, cardY + 0.5 + thumbH - 4.5, cardW - 1, 4.5, 'F');
          pdf.setFont('helvetica', 'bold');
          pdf.setFontSize(6);
          pdf.setTextColor(255, 170, 60);
          pdf.text(frameLine, cardX + cardW / 2, cardY + 0.5 + thumbH - 1.5, { align: 'center' });
        }

        // Status badge
        const statusLabel = STATUS_LABELS[shot.status] || shot.status;
        const statusColor = STATUS_COLORS[shot.status] || [100, 100, 110];
        pdf.setFillColor(statusColor[0], statusColor[1], statusColor[2]);
        const badgeW = pdf.getStringUnitWidth(statusLabel) * 6 / pdf.internal.scaleFactor + 4;
        pdf.roundedRect(cardX + cardW - badgeW - 2, cardY + 2, badgeW, 4, 1, 1, 'F');
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(6);
        pdf.setTextColor(255, 255, 255);
        pdf.text(statusLabel, cardX + cardW - badgeW / 2 - 2, cardY + 4.8, { align: 'center' });

        // Shot number (top-left of thumbnail)
        pdf.setFillColor(0, 0, 0, 0.6 as any);
        pdf.roundedRect(cardX + 2, cardY + 2, 8, 4, 1, 1, 'F');
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(6);
        pdf.setTextColor(255, 255, 255);
        pdf.text(`#${i + 1}`, cardX + 6, cardY + 4.8, { align: 'center' });

        // Text area below thumbnail
        let textY = cardY + thumbH + cardPadding + 4;

        // Shot name
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(8);
        pdf.setTextColor(230, 230, 240);
        const nameText = shot.name.length > 30 ? shot.name.slice(0, 30) + '...' : shot.name;
        pdf.text(nameText, cardX + cardPadding, textY);
        textY += 4;

        // Description
        if (shot.description) {
          pdf.setFont('helvetica', 'normal');
          pdf.setFontSize(7);
          pdf.setTextColor(160, 160, 170);
          const descLines = wrapText(shot.description, cardW - cardPadding * 2 - 2, 7);
          const showLines = descLines.slice(0, 3);
          for (const line of showLines) {
            pdf.text(line, cardX + cardPadding, textY);
            textY += 3;
          }
          textY += 1;
        }

        // Dialogue
        if (includeDialogue && shot.dialogue) {
          pdf.setFillColor(50, 50, 60);
          const diagLines = wrapText(shot.dialogue, cardW - cardPadding * 2 - 8, 7);
          const showDiag = diagLines.slice(0, 3);
          const diagBlockH = showDiag.length * 3 + 2;
          pdf.roundedRect(cardX + cardPadding, textY - 1, cardW - cardPadding * 2, diagBlockH, 1, 1, 'F');

          pdf.setFont('helvetica', 'italic');
          pdf.setFontSize(7);
          pdf.setTextColor(180, 180, 200);
          // Dialogue icon indicator
          pdf.text('"', cardX + cardPadding + 1.5, textY + 2);
          for (let j = 0; j < showDiag.length; j++) {
            pdf.text(showDiag[j], cardX + cardPadding + 4, textY + 2 + j * 3);
          }
          textY += diagBlockH + 1;
        }

        // Shot details
        if (includeShotDetails && (shot.shotType || shot.cameraMovement)) {
          pdf.setFont('helvetica', 'normal');
          pdf.setFontSize(6);
          pdf.setTextColor(120, 120, 140);
          const details: string[] = [];
          if (shot.shotType) details.push(shot.shotType.replace('_', ' '));
          if (shot.cameraMovement) details.push(shot.cameraMovement);
          if (shot.duration) details.push(`${shot.duration}s`);
          pdf.text(details.join(' | '), cardX + cardPadding, textY + 1);
        }

        // If we're at the last column, advance curY
        if (col === columns - 1 || i === shotsInScene.length - 1) {
          // Find the max card height in this row
          curY += cardH + colGap;
        }
      }
    }

    // Add footer to last page
    addFooter();

    // Output PDF
    const pdfBuffer = Buffer.from(pdf.output('arraybuffer'));
    const safeTitle = pdfTitle.replace(/[^a-zA-Z0-9_-]/g, '_');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}_storyboard.pdf"`);
    res.setHeader('Content-Length', pdfBuffer.length.toString());
    res.end(pdfBuffer);
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Storyboard PDF export error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

export default router;

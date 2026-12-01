import { Router } from 'express';
import { z } from 'zod';
import { and, eq, desc } from 'drizzle-orm';
import { createCanvas, loadImage } from 'canvas';
import { db } from '../db/index.js';
import { palettes } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { mediaCaller, readOwnMedia } from '../lib/own-media.js';
import { HttpError, errorBody, fail, failWith, failUnexpected } from '../lib/http-errors.js';

import { clientMessage } from '../lib/client-errors.js';
import { declareBody } from '../lib/strict-body.js';
const router = Router();

// ============================================
// Types
// ============================================

interface PaletteColor {
  hex: string;
  rgb: [number, number, number];
  percentage: number;
  name: string;
}

/** Safely extract a single string param */
function param(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

// ============================================
// Color naming — nearest match against basic colors
// ============================================

const BASIC_COLORS: { name: string; rgb: [number, number, number] }[] = [
  { name: 'Black', rgb: [0, 0, 0] },
  { name: 'White', rgb: [255, 255, 255] },
  { name: 'Red', rgb: [255, 0, 0] },
  { name: 'Dark Red', rgb: [139, 0, 0] },
  { name: 'Orange', rgb: [255, 165, 0] },
  { name: 'Yellow', rgb: [255, 255, 0] },
  { name: 'Gold', rgb: [255, 215, 0] },
  { name: 'Green', rgb: [0, 128, 0] },
  { name: 'Lime', rgb: [0, 255, 0] },
  { name: 'Dark Green', rgb: [0, 100, 0] },
  { name: 'Teal', rgb: [0, 128, 128] },
  { name: 'Cyan', rgb: [0, 255, 255] },
  { name: 'Blue', rgb: [0, 0, 255] },
  { name: 'Navy', rgb: [0, 0, 128] },
  { name: 'Sky Blue', rgb: [135, 206, 235] },
  { name: 'Purple', rgb: [128, 0, 128] },
  { name: 'Violet', rgb: [148, 0, 211] },
  { name: 'Magenta', rgb: [255, 0, 255] },
  { name: 'Pink', rgb: [255, 192, 203] },
  { name: 'Brown', rgb: [139, 69, 19] },
  { name: 'Beige', rgb: [245, 245, 220] },
  { name: 'Gray', rgb: [128, 128, 128] },
  { name: 'Light Gray', rgb: [192, 192, 192] },
  { name: 'Dark Gray', rgb: [64, 64, 64] },
];

function colorDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

function nameColor(rgb: [number, number, number]): string {
  let bestName = 'Unknown';
  let bestDist = Infinity;
  for (const c of BASIC_COLORS) {
    const d = colorDistance(rgb, c.rgb);
    if (d < bestDist) {
      bestDist = d;
      bestName = c.name;
    }
  }
  return bestName;
}

function rgbToHex(r: number, g: number, b: number): string {
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

// ============================================
// K-means color quantization
// ============================================

function kMeans(
  pixels: [number, number, number][],
  k: number,
  maxIter = 20,
): { centroid: [number, number, number]; count: number }[] {
  // Initialize centroids by picking evenly spaced pixels
  const step = Math.max(1, Math.floor(pixels.length / k));
  let centroids: [number, number, number][] = [];
  for (let i = 0; i < k; i++) {
    centroids.push([...pixels[Math.min(i * step, pixels.length - 1)]]);
  }

  let assignments = new Int32Array(pixels.length);

  for (let iter = 0; iter < maxIter; iter++) {
    // Assign each pixel to nearest centroid
    let changed = false;
    for (let i = 0; i < pixels.length; i++) {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const d = colorDistance(pixels[i], centroids[c]);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = c;
        }
      }
      if (assignments[i] !== bestIdx) {
        assignments[i] = bestIdx;
        changed = true;
      }
    }

    if (!changed) break;

    // Recompute centroids
    const sums: number[][] = Array.from({ length: k }, () => [0, 0, 0]);
    const counts = new Int32Array(k);

    for (let i = 0; i < pixels.length; i++) {
      const c = assignments[i];
      sums[c][0] += pixels[i][0];
      sums[c][1] += pixels[i][1];
      sums[c][2] += pixels[i][2];
      counts[c]++;
    }

    for (let c = 0; c < k; c++) {
      if (counts[c] > 0) {
        centroids[c] = [
          Math.round(sums[c][0] / counts[c]),
          Math.round(sums[c][1] / counts[c]),
          Math.round(sums[c][2] / counts[c]),
        ];
      }
    }
  }

  // Count final assignments
  const finalCounts = new Int32Array(k);
  for (let i = 0; i < pixels.length; i++) {
    finalCounts[assignments[i]]++;
  }

  return centroids.map((centroid, i) => ({
    centroid,
    count: finalCounts[i],
  }));
}

// ============================================
// Mood-to-palette mappings
// ============================================

const MOOD_PALETTES: Record<string, { name: string; colors: string[] }[]> = {
  warm: [
    { name: 'Golden Hour', colors: ['#FF6B35', '#F7C59F', '#EFEFD0', '#004E89', '#1A659E'] },
    { name: 'Sunset Glow', colors: ['#FF4E50', '#FC913A', '#F9D423', '#EDE574', '#E1F5C4'] },
    { name: 'Amber Warmth', colors: ['#8B4513', '#CD853F', '#DEB887', '#F5DEB3', '#FAEBD7'] },
  ],
  cold: [
    { name: 'Arctic Chill', colors: ['#0B3D91', '#1B5299', '#5B9BD5', '#AECFE4', '#E8F4F8'] },
    { name: 'Frozen Lake', colors: ['#2C3E50', '#34495E', '#5DADE2', '#AED6F1', '#EBF5FB'] },
    { name: 'Winter Night', colors: ['#1A1A2E', '#16213E', '#0F3460', '#533483', '#E94560'] },
  ],
  noir: [
    { name: 'Film Noir', colors: ['#0D0D0D', '#1A1A1A', '#333333', '#666666', '#D4AF37'] },
    { name: 'Dark Mystery', colors: ['#121212', '#1E1E1E', '#2D2D2D', '#8B0000', '#C0C0C0'] },
    { name: 'Shadow Play', colors: ['#0A0A0A', '#1C1C1C', '#2E2E2E', '#4A4A4A', '#B8860B'] },
  ],
  tropical: [
    { name: 'Paradise Island', colors: ['#00B4D8', '#0077B6', '#48CAE4', '#90E0EF', '#CAF0F8'] },
    { name: 'Jungle Fever', colors: ['#2D6A4F', '#40916C', '#52B788', '#74C69D', '#FFD166'] },
    { name: 'Coral Reef', colors: ['#FF6F61', '#FFB347', '#77DD77', '#6EC4DB', '#B39EB5'] },
  ],
  sunset: [
    { name: 'Desert Sunset', colors: ['#FF4500', '#FF6347', '#FF7F50', '#FFA07A', '#2F4F4F'] },
    { name: 'Ocean Sunset', colors: ['#FF6B6B', '#EE5A24', '#F79F1F', '#FFC312', '#1B1464'] },
    { name: 'Purple Dusk', colors: ['#6C3483', '#8E44AD', '#BB8FCE', '#D2B4DE', '#F5B041'] },
  ],
  nature: [
    { name: 'Forest Floor', colors: ['#1B4332', '#2D6A4F', '#40916C', '#52B788', '#8B4513'] },
    { name: 'Spring Bloom', colors: ['#F8BBD0', '#F48FB1', '#81C784', '#66BB6A', '#4CAF50'] },
    { name: 'Autumn Leaves', colors: ['#8B4513', '#D2691E', '#DAA520', '#B8860B', '#556B2F'] },
  ],
  pastel: [
    { name: 'Soft Dreams', colors: ['#FFB3BA', '#FFDFBA', '#FFFFBA', '#BAFFC9', '#BAE1FF'] },
    { name: 'Cotton Candy', colors: ['#F4C2C2', '#FF6961', '#FDFD96', '#77DD77', '#AEC6CF'] },
    { name: 'Lavender Mist', colors: ['#E6E6FA', '#D8BFD8', '#DDA0DD', '#EE82EE', '#FFB6C1'] },
  ],
  cinematic: [
    { name: 'Blade Runner', colors: ['#0D0221', '#0F084B', '#26408B', '#A6CFD5', '#FF2E63'] },
    { name: 'Wes Anderson', colors: ['#F4A460', '#E8998D', '#8DB580', '#69B578', '#F9DCC4'] },
    { name: 'Kubrick Red', colors: ['#1A1A1A', '#8B0000', '#DC143C', '#FFFFFF', '#000000'] },
  ],
  corporate: [
    { name: 'Professional Blue', colors: ['#003366', '#336699', '#6699CC', '#99CCFF', '#F5F5F5'] },
    { name: 'Modern Tech', colors: ['#1A1A2E', '#16213E', '#0F3460', '#E94560', '#FFFFFF'] },
    { name: 'Clean Slate', colors: ['#2C3E50', '#34495E', '#7F8C8D', '#BDC3C7', '#ECF0F1'] },
  ],
  horror: [
    { name: 'Blood Moon', colors: ['#0D0D0D', '#1A0000', '#4D0000', '#8B0000', '#DC143C'] },
    { name: 'Haunted', colors: ['#1A1A2E', '#0D1117', '#2E2E3A', '#4A4E69', '#22B14C'] },
    { name: 'The Void', colors: ['#000000', '#0D0D0D', '#1A1A1A', '#333333', '#660000'] },
  ],
};

function findMoodPalettes(mood: string): { name: string; colors: string[] }[] {
  const lowerMood = mood.toLowerCase().trim();

  // Direct match
  if (MOOD_PALETTES[lowerMood]) {
    return MOOD_PALETTES[lowerMood];
  }

  // Keyword search — check if the mood contains any known key
  for (const [key, palettes] of Object.entries(MOOD_PALETTES)) {
    if (lowerMood.includes(key) || key.includes(lowerMood)) {
      return palettes;
    }
  }

  // Fuzzy: check for warm/cold variants
  if (/warm|hot|fire|cozy|amber/.test(lowerMood)) return MOOD_PALETTES.warm;
  if (/cold|ice|frozen|winter|cool/.test(lowerMood)) return MOOD_PALETTES.cold;
  if (/dark|noir|moody|shadow|gritty/.test(lowerMood)) return MOOD_PALETTES.noir;
  if (/tropic|beach|island|summer|ocean/.test(lowerMood)) return MOOD_PALETTES.tropical;
  if (/sunset|sunrise|dawn|dusk|evening/.test(lowerMood)) return MOOD_PALETTES.sunset;
  if (/nature|forest|tree|leaf|green|earth/.test(lowerMood)) return MOOD_PALETTES.nature;
  if (/pastel|soft|gentle|light|dreamy/.test(lowerMood)) return MOOD_PALETTES.pastel;
  if (/cinema|film|movie|retro|vintage/.test(lowerMood)) return MOOD_PALETTES.cinematic;
  if (/corporate|business|professional|tech|clean/.test(lowerMood)) return MOOD_PALETTES.corporate;
  if (/horror|scary|creepy|blood|spooky/.test(lowerMood)) return MOOD_PALETTES.horror;

  // Fallback: return cinematic
  return MOOD_PALETTES.cinematic;
}

/**
 * The dominant colours of an image (k-means over a 100×100 downscale), most frequent first.
 * Null when the image has no visible pixels. Exported for tests.
 */
export async function extractPalette(data: Buffer, numColors: number): Promise<PaletteColor[] | null> {
  const image = await loadImage(data);

  // Resize to 100x100 for speed
  const canvas = createCanvas(100, 100);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0, 100, 100);

  // Extract pixel data
  const imageData = ctx.getImageData(0, 0, 100, 100);
  const pixels: [number, number, number][] = [];

  for (let i = 0; i < imageData.data.length; i += 4) {
    const r = imageData.data[i];
    const g = imageData.data[i + 1];
    const b = imageData.data[i + 2];
    const a = imageData.data[i + 3];
    // Skip fully transparent pixels
    if (a < 128) continue;
    pixels.push([r, g, b]);
  }

  if (pixels.length === 0) return null;

  // Run k-means
  const clusters = kMeans(pixels, numColors);
  const totalPixels = pixels.length;

  // Sort by dominance (most frequent first)
  clusters.sort((a, b) => b.count - a.count);

  return clusters
    .filter((c) => c.count > 0)
    .map((c) => ({
      hex: rgbToHex(c.centroid[0], c.centroid[1], c.centroid[2]),
      rgb: c.centroid,
      percentage: Math.round((c.count / totalPixels) * 100),
      name: nameColor(c.centroid),
    }));
}

// ============================================
// POST /api/palette/extract — Extract colors from image
// ============================================

const extractSchema = z.object({
  imageUrl: z.string().min(1),
  numColors: z.number().min(2).max(10).optional().default(5),
});

declareBody('POST', '/palette/extract', extractSchema);
router.post('/palette/extract', requireAuth, async (req, res) => {
  try {
    const { imageUrl, numColors } = extractSchema.parse(req.body);

    // One of the caller's own uploads, read from disk. Nothing is fetched from an address a
    // client gives; anything else is 404 `not_found` (lib/own-media.ts).
    const media = await readOwnMedia(imageUrl, 'imageUrl', mediaCaller(req));
    const colors = await extractPalette(media.data, numColors);
    if (!colors) {
      fail(res, 400, 'no_images', 'Image has no visible pixels');
      return;
    }


    res.json({ colors });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    if (err instanceof HttpError) { failWith(res, err.status, errorBody(err)); return; }
    console.error('Palette extract error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// POST /api/projects/:projectId/palette — Save a palette
// ============================================

const saveSchema = z.object({
  name: z.string().min(1).max(100),
  colors: z.array(z.string()).min(1).max(10),
  sceneId: z.string().optional(),
  type: z.enum(['mood', 'extracted', 'custom']).optional().default('custom'),
});

declareBody('POST', '/projects/:projectId/palette', saveSchema);
router.post('/projects/:projectId/palette', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const params = saveSchema.parse(req.body);

    const [palette] = await db.insert(palettes).values({
      projectId,
      name: params.name,
      colors: params.colors,
      sceneId: params.sceneId ?? null,
      type: params.type,
    }).returning();

    res.json({ data: palette });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Save palette error:', err);
    failUnexpected(res, err);
  }
});

// ============================================
// GET /api/projects/:projectId/palettes — Get all palettes
// ============================================

router.get('/projects/:projectId/palettes', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const rows = await db.select().from(palettes)
      .where(eq(palettes.projectId, projectId))
      .orderBy(desc(palettes.createdAt));
    res.json({ data: rows });
  } catch (err) {
    console.error('List palettes error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// DELETE /api/projects/:projectId/palette/:paletteId
// ============================================

router.delete('/projects/:projectId/palette/:paletteId', requireAuth, async (req, res) => {
  try {
    const projectId = param(req.params.projectId);
    const paletteId = param(req.params.paletteId);

    const deleted = await db.delete(palettes)
      .where(and(eq(palettes.id, paletteId), eq(palettes.projectId, projectId)))
      .returning({ id: palettes.id });

    if (deleted.length === 0) {
      fail(res, 404, 'not_found', 'Palette not found', { what: 'palette' });
      return;
    }

    res.json({ data: { success: true } });
  } catch (err) {
    console.error('Delete palette error:', err);
    fail(res, 500, 'internal_error', 'Internal server error');
  }
});

// ============================================
// POST /api/palette/suggest — Suggest palettes based on mood
// ============================================

const suggestSchema = z.object({
  mood: z.string().min(1).max(200),
});

declareBody('POST', '/palette/suggest', suggestSchema);
router.post('/palette/suggest', requireAuth, async (req, res) => {
  try {
    const { mood } = suggestSchema.parse(req.body);
    const palettes = findMoodPalettes(mood);
    res.json({ data: palettes });
  } catch (err) {
    if (err instanceof z.ZodError) {
      fail(res, 400, 'validation_failed', 'Validation failed', { details: err.errors });
      return;
    }
    console.error('Suggest palette error:', err);
    failUnexpected(res, err);
  }
});

export default router;

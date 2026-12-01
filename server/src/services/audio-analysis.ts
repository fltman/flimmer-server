/**
 * The Copilot's listening tool, `analyze_audio`: a segment of one audio clip is cut out as a
 * 16 kHz mono WAV and sent, with the question, to a language model that answers in text
 * (`AUDIO_ANALYSIS_DESTINATION`: OpenRouter, and through it Google's model). It runs on the
 * server's own OpenRouter key (services/llm.ts, `keyFrom: 'server'`: the consent names who pays).
 *
 * THE ORDER, which is the point of this file:
 *   1. the arguments and the clip (database only);
 *   2. the key: without one the answer is `missing_key`;
 *   3. the workspace's consent (services/audio-consent.ts): without it the answer is
 *      `needs_consent`, and `onNeedsConsent` is told so that the reply can carry the question;
 *   4. only then is the clip's file opened, the segment cut and the one request sent.
 * Before step 4 nothing of the clip's sound is read from disk, and nothing is sent anywhere.
 *
 * What the model gets back is the analysis as text, or a small JSON object with a `status`
 * (`needs_consent`, `missing_key`) that says nothing was sent and what the user can do.
 *
 * THE USER IS ASKED BEFORE EVERY CALL (a design decision of
 * 2026-11-25: sound of people's voices is closer to a transcription, which always asks, and its
 * price is not in the message's estimate). In the Copilot the call stops the tool loop when steps
 * 1–3 pass (`prepareAudioAnalysis`): the reply carries an `audio_analysis_request` action with
 * the clip, the segment's length, where it goes and its price, and only the app's answer
 * `{"decision": "run"}` in the next request's `toolResults` runs step 4. `{"decision": "declined"}`
 * gives the model `AUDIO_ANALYSIS_DECLINED` and sends nothing (lib/copilot-turn.ts).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { projects } from '../db/schema.js';
import { MissingApiKeyError, ProviderError } from '../lib/http-errors.js';
import { uploadsDir } from '../lib/paths.js';
import { callText } from './llm.js';
import { envKey } from '../lib/provider-keys.js';
import { STANDALONE } from '../lib/runtime.js';
import { getAudioTracks } from '../routes/audio.js';
import { AUDIO_ANALYSIS_DESTINATION, audioConsentAllowed, audioPayer, type AudioPayer } from './audio-consent.js';
import { finite, runMedia } from './ffmpeg-exec.js';

const MAX_SEGMENT_BYTES = 20 * 1024 * 1024;

export interface AudioAnalysisDeps {
  /** Sends the one request to the model. Default: `fetch`. Tests pass their own. */
  transport?: (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<Response>;
  /**
   * Cuts `start`…`end` seconds out of the clip's file and returns the WAV. The only place the
   * clip's file is opened. Default: ffmpeg, through a temporary file that is removed.
   */
  cutSegment?: (audioPath: string, start: number, end: number) => Buffer;
}

/** What the question to the user is about: where the segment would go and who pays. */
export interface AudioConsentRequest {
  service: string;
  model: string;
  modelProvider: string;
  paidBy: AudioPayer;
}

/** One call that may go once the user says yes: what the question shows. */
export interface AudioAnalysisRequest {
  trackId: string;
  /** The clip's name as the user knows it. */
  clipName: string;
  startTime: number;
  endTime: number;
  /** The segment's length in seconds. */
  seconds: number;
  service: string;
  model: string;
  modelProvider: string;
  paidBy: AudioPayer;
  /**
   * Always null for now: OpenRouter bills the sound by the tokens the model counts from it, and
   * no list states a price per second of sound, so the price is not known in advance. Never a
   * stand-in figure.
   */
  price: null;
}

/** Steps 1–3: ready to ask the user, or the answer the model gets at once (nothing read or sent). */
export type PreparedAudioAnalysis =
  | { ready: true; request: AudioAnalysisRequest }
  | { ready: false; answer: string; consent?: AudioConsentRequest };

/** What the model is told when the user said no to one call. Nothing was read or sent. */
export const AUDIO_ANALYSIS_DECLINED = JSON.stringify({
  status: 'declined_by_user',
  sent: false,
  message: 'The user declined the audio analysis when Flimmer asked: nothing was sent and nothing was listened to. '
    + 'Say so in your reply in one sentence, answer what you can without it, do not guess what the audio contains, '
    + 'and do not call analyze_audio again in this turn.',
});

function cutWithFfmpeg(audioPath: string, start: number, end: number): Buffer {
  const tmpFile = path.join(tmpdir(), `copilot-audio-${randomUUID()}.wav`);
  try {
    runMedia('ffmpeg', ['-y', '-i', audioPath, '-ss', start, '-to', end, '-ar', 16000, '-ac', 1, '-f', 'wav', tmpFile], 30_000);
    return fs.readFileSync(tmpFile);
  } finally {
    // ffmpeg may have written part of the file before it failed.
    fs.rmSync(tmpFile, { force: true });
  }
}

/** Where the missing key is added, in this way of running. */
function keyPlace(): string {
  return STANDALONE
    ? 'The user adds their own OpenRouter key in the Flimmer app: Inställningar › Arbetssätt › AI-nycklar.'
    : "The server's owner adds OPENROUTER_API_KEY to the server's environment.";
}

/**
 * Whether the listening could run in the project's workspace at all: the key is there and the
 * workspace has allowed it (steps 2 and 3). Only then is the user asked about each call; without
 * it the call answers `missing_key` or `needs_consent` at once and sends nothing.
 */
export async function audioListeningPossible(projectId: string): Promise<boolean> {
  if (!envKey('openrouter')) return false;
  const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { workspaceId: true } });
  return !!project && (await audioConsentAllowed(project.workspaceId));
}

/**
 * Steps 1–3 for one call, without reading the clip's sound or sending anything: the arguments
 * and the clip, the key, the workspace's consent.
 */
export async function prepareAudioAnalysis(projectId: string, args: Record<string, unknown>): Promise<PreparedAudioAnalysis> {
  const { startTime, endTime, trackId } = args as { startTime: unknown; endTime: unknown; trackId?: string };

  // 1. The arguments and the clip. The database only.
  const tracks = await getAudioTracks(projectId);
  if (tracks.length === 0) return { ready: false, answer: 'No audio tracks found in this project.' };
  // Require an explicit trackId so the AI can't silently grab audio from an unrelated story.
  // A project can contain multiple stories and audio tracks aren't story-scoped in the DB —
  // listing the tracks lets the AI (or user) pick the right one deliberately.
  const available = () => tracks.map((t) => `${t.id} (${t.originalName})`).join(', ');
  if (!trackId) return { ready: false, answer: `Please specify trackId. Available tracks: ${available()}` };
  const track = tracks.find((t) => t.id === trackId);
  if (!track) return { ready: false, answer: `Audio track not found. Available tracks: ${available()}` };
  let start: number, end: number;
  try {
    start = finite(startTime, 'startTime');
    end = finite(endTime, 'endTime');
  } catch (err) {
    return { ready: false, answer: `Invalid time range: ${(err as Error).message}` };
  }
  if (start < 0 || end <= start) return { ready: false, answer: 'Invalid time range.' };

  // 2. The key (the server's own; in local mode the one the app passed).
  const key = envKey('openrouter');
  if (!key) {
    return { ready: false, answer: JSON.stringify({
      status: 'missing_key',
      provider: 'openrouter',
      sent: false,
      message: `${new MissingApiKeyError('openrouter').message}. Cannot listen to audio. ${keyPlace()} Nothing was sent.`,
    }) };
  }

  // 3. The workspace's consent.
  const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { workspaceId: true } });
  if (!project || !(await audioConsentAllowed(project.workspaceId))) {
    const request: AudioConsentRequest = {
      service: AUDIO_ANALYSIS_DESTINATION.service,
      model: AUDIO_ANALYSIS_DESTINATION.model,
      modelProvider: AUDIO_ANALYSIS_DESTINATION.modelProvider,
      paidBy: audioPayer(),
    };
    return { ready: false, consent: request, answer: JSON.stringify({
      status: 'needs_consent',
      consent: 'audio_cloud',
      sent: false,
      destination: { service: request.service, model: request.model, modelProvider: request.modelProvider },
      paidBy: request.paidBy,
      message: 'Nothing was sent and nothing was listened to. Listening sends a segment of the clip\'s sound to '
        + `${request.service} and through it to ${request.modelProvider}'s model ${request.model}, and this workspace has not allowed that. `
        + 'Flimmer is now asking the user, next to your reply. Tell the user briefly that you have not listened yet and why, '
        + 'and that they can ask again once it is allowed. Do not call analyze_audio again in this turn, and do not guess what the audio contains.',
    }) };
  }
  return { ready: true, request: {
    trackId: track.id, clipName: track.originalName, startTime: start, endTime: end, seconds: end - start,
    service: AUDIO_ANALYSIS_DESTINATION.service, model: AUDIO_ANALYSIS_DESTINATION.model,
    modelProvider: AUDIO_ANALYSIS_DESTINATION.modelProvider, paidBy: audioPayer(), price: null,
  } };
}

/**
 * Runs the tool for one call: steps 1–3, then step 4. `onNeedsConsent` is called (at most once
 * per call) when the workspace has not allowed it; nothing was read or sent then. In the Copilot
 * this runs only after the user said yes to this call (`prepareAudioAnalysis`, above).
 */
export async function analyzeAudio(
  projectId: string,
  args: Record<string, unknown>,
  deps: AudioAnalysisDeps = {},
  onNeedsConsent?: (request: AudioConsentRequest) => void,
): Promise<string> {
  const prepared = await prepareAudioAnalysis(projectId, args);
  if (!prepared.ready) {
    if (prepared.consent) onNeedsConsent?.(prepared.consent);
    return prepared.answer;
  }
  const { question } = args as { question?: string };
  const start = prepared.request.startTime, end = prepared.request.endTime;
  const tracks = await getAudioTracks(projectId);
  const track = tracks.find((t) => t.id === prepared.request.trackId)!;

  // 4. From here the clip's file is opened and its sound leaves the process.
  const audioPath = path.join(uploadsDir('audio'), track.filename);
  if (!fs.existsSync(audioPath)) return `Audio file not found on disk: ${track.filename}`;
  let segment: Buffer;
  try {
    segment = (deps.cutSegment ?? cutWithFfmpeg)(audioPath, start, end);
  } catch (err) {
    return `Failed to extract audio segment: ${(err as Error).message}`;
  }
  if (segment.length > MAX_SEGMENT_BYTES) return 'Audio segment too large (>20MB). Try a shorter time range.';

  // Through the common text interface (services/llm.ts), on the server's own key (the consent
  // names who pays), so to OpenRouter's own host only; `deps.transport` stands in for the
  // connection in tests.
  let answer: string;
  try {
    answer = (await callText([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Analyze this audio segment (from ${start}s to ${end}s of "${track.originalName}").\n\nQuestion: ${question ?? ''}\n\nProvide a detailed analysis.`,
          },
          { type: 'input_audio', input_audio: { data: segment.toString('base64'), format: 'wav' } },
        ],
      },
    ], {
      model: AUDIO_ANALYSIS_DESTINATION.model, provider: 'openrouter', keyFrom: 'server', maxTokens: 4096, timeout: 120_000,
      providerTransport: deps.transport ? (url, init) => deps.transport!(url, init as any) : undefined,
    })).content;
  } catch (err) {
    if (err instanceof ProviderError) return `Gemini audio analysis error: ${err.message}`;
    throw err;
  }
  return answer || 'No analysis returned from Gemini.';
}

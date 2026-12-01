/**
 * The requests Flimmer makes to ElevenLabs, in one place so that both routes that speak
 * (routes/voiceover.ts, routes/radio-play.ts) send the key the same way: through
 * `providerFetch`, to ElevenLabs' own host only (lib/provider-hosts.ts). The answer to a
 * speech request is the sound itself; ElevenLabs names no address to fetch, and none is followed.
 */
import { providerFetch } from '../lib/provider-hosts.js';
import { HttpError, ProviderError } from '../lib/http-errors.js';
import { modelsOf, type RegistryModel } from '../lib/model-registry.js';
import { redact } from '../lib/provider-log.js';

export const ELEVENLABS_API_URL = 'https://api.elevenlabs.io/v1';

/** `GET /v1/voices`. */
export function elevenLabsVoices(apiKey: string): Promise<Response> {
  return providerFetch('elevenlabs', apiKey, `${ELEVENLABS_API_URL}/voices`);
}

/** `POST /v1/text-to-speech/{voice_id}`: the voice id is one path segment, whatever it contains. */
export function elevenLabsSpeech(apiKey: string, voiceId: string, body: Record<string, unknown>): Promise<Response> {
  return providerFetch('elevenlabs', apiKey, `${ELEVENLABS_API_URL}/text-to-speech/${encodeURIComponent(voiceId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify(body),
  });
}

/**
 * The categories ElevenLabs gives the user's OWN cloned voices: an instant clone (`cloned`) and
 * a professional one (`professional`). They are listed and usable like every other voice
 * (and a cloned voice is marked as one).
 */
export const CLONED_VOICE_CATEGORIES: readonly string[] = Object.freeze(['cloned', 'professional']);

export interface ListedVoice { voiceId: string; name: string; category: string; cloned: boolean; previewUrl: string }

/**
 * `GET /v1/voices` as Flimmer lists it: every voice the account has, the user's own cloned
 * ones included and marked (`cloned`). A voice without an id is left out (it cannot be used);
 * nothing else is filtered.
 */
export function listedVoices(answer: unknown): ListedVoice[] {
  const voices = (answer as { voices?: unknown })?.voices;
  if (!Array.isArray(voices)) return [];
  return voices.flatMap((v: any) => {
    if (typeof v?.voice_id !== 'string' || !v.voice_id) return [];
    const category = typeof v.category === 'string' && v.category ? v.category : 'custom';
    return [{
      voiceId: v.voice_id,
      name: typeof v.name === 'string' && v.name ? v.name : v.voice_id,
      category,
      cloned: CLONED_VOICE_CATEGORIES.includes(category),
      previewUrl: typeof v.preview_url === 'string' ? v.preview_url : '',
    }];
  });
}

// ------------------------------------------------------------------
// Speech in the register's voice models (voice-over and radio plays)
// ------------------------------------------------------------------

/** The register's voice models (lib/model-registry.ts), the first being the default. */
export const VOICE_MODELS: readonly RegistryModel[] = Object.freeze(modelsOf('voice', 'elevenlabs'));

/** 400 `unknown_model`: a voice model that is not one of the register's. */
export class UnknownVoiceModelError extends HttpError {
  readonly code = 'unknown_model';
  constructor(readonly model: string) {
    super(400, `Unknown voice model. Flimmer can use: ${VOICE_MODELS.map((m) => m.id).join(', ')}`, 'unknown_model');
    this.name = 'UnknownVoiceModelError';
  }
}

/**
 * The account's voices by id, with their names and whether each is the user's own cloned voice:
 * what a voice-over or a radio play's line is marked with (lib/cloned-voice.ts). A free request;
 * it never throws (an empty map when the list cannot be read: nothing is then marked by it).
 */
export async function voicesById(apiKey: string): Promise<Map<string, ListedVoice>> {
  try {
    const response = await elevenLabsVoices(apiKey);
    if (!response.ok) return new Map();
    return new Map(listedVoices(await response.json()).map((v) => [v.voiceId, v]));
  } catch {
    return new Map();
  }
}

/** The voice model a request names, or the default; `UnknownVoiceModelError` for any other. */
export function voiceModel(id?: string | null): RegistryModel {
  if (!id) return VOICE_MODELS[0];
  const found = VOICE_MODELS.find((m) => m.id === id);
  if (!found) throw new UnknownVoiceModelError(id.slice(0, 80));
  return found;
}

/**
 * Text in parts of at most `max` characters, cut after a sentence where one ends in time (else
 * after a word, else hard), so each part is a request ElevenLabs takes. Nothing is dropped:
 * the parts joined are the text.
 */
export function speechParts(text: string, max: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const sentence = Math.max(...['. ', '! ', '? ', '.\n', '!\n', '?\n', '\n\n'].map((end) => window.lastIndexOf(end)));
    const word = window.lastIndexOf(' ');
    const cut = sentence > max / 3 ? sentence + 1 : word > max / 3 ? word + 1 : max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length) parts.push(rest);
  return parts;
}

/** ElevenLabs' own words for a refusal (`{detail: {message}}`, `{detail: [{msg}]}`, or the body). */
export function elevenLabsErrorText(status: number, body: string): string {
  let said = body;
  try {
    const parsed = JSON.parse(body) as { detail?: unknown };
    const detail = parsed?.detail as any;
    if (typeof detail === 'string') said = detail;
    else if (detail && typeof detail.message === 'string') said = [detail.status, detail.message].filter((v) => typeof v === 'string' && v).join(': ');
    else if (Array.isArray(detail)) said = detail.map((d: any) => d?.msg ?? d?.message).filter((v: unknown) => typeof v === 'string').join('; ') || body;
  } catch { /* not JSON */ }
  return `ElevenLabs error (${status}): ${redact(said).slice(0, 600)}`;
}

/** Whether the bytes begin like an MP3 (an ID3 tag or an MPEG audio frame). */
function looksLikeMp3(bytes: Buffer): boolean {
  if (bytes.length < 4) return false;
  if (bytes.subarray(0, 3).toString('latin1') === 'ID3') return true;
  return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
}

async function soundOf(res: Response): Promise<Buffer> {
  if (!res.ok) throw new ProviderError('elevenlabs', elevenLabsErrorText(res.status, await res.text()));
  const bytes = Buffer.from(await res.arrayBuffer());
  // A 2xx that is not sound (empty, JSON, an error page) is no clip: nothing is stored.
  if (!looksLikeMp3(bytes)) throw new ProviderError('elevenlabs', 'ElevenLabs answered without sound.');
  return bytes;
}

/** `POST /v1/text-to-dialogue`: one speaker is one input (Eleven v4's documented route). */
export function elevenLabsDialogue(apiKey: string, body: Record<string, unknown>): Promise<Response> {
  return providerFetch('elevenlabs', apiKey, `${ELEVENLABS_API_URL}/text-to-dialogue?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify(body),
  });
}

export interface VoiceSettings { stability: number; similarity: number }

/**
 * The ElevenLabs route a voice model's speech goes to: `text-to-dialogue` for a model sent in
 * parts (`limits.maxCharactersPerRequest`: Eleven v4), else `text-to-speech`. The price follows
 * the route (the register's `price.endpoint`): ElevenLabs' API page prices Text to Speech and not
 * Text to Dialogue, so Eleven v4's price is unknown and Multilingual v2's is known.
 */
export function speechRoute(model: RegistryModel): 'text-to-speech' | 'text-to-dialogue' {
  return model.limits?.maxCharactersPerRequest ? 'text-to-dialogue' : 'text-to-speech';
}

/**
 * One clip of speech, as MP3 bytes, in the register's voice model `model`:
 *  - `eleven_multilingual_v2`: `POST /v1/text-to-speech/{voice_id}` with `voice_settings:
 *    {stability, similarity_boost}`, as before;
 *  - `eleven_v4`: `POST /v1/text-to-dialogue` with `inputs: [{text, voice_id}]`, `model_id` and
 *    `settings: {stability, similarity}` (note: `similarity`, not `similarity_boost`), in parts
 *    of at most 2,000 characters ("For reliable generation, keep the total character count …
 *    at or below 2,000 characters per request"), joined into one clip. ElevenLabs' models page
 *    says "Eleven v4 is available via the Text to Dialogue API"; whether the plain speech
 *    endpoint takes it too is not documented.
 * A refusal is thrown in ElevenLabs' words, an answer that is not sound as such; nothing is
 * written here (the caller stores the bytes). Not tried with a real call.
 */
export async function synthesizeSpeech(apiKey: string, voiceId: string, text: string, model: RegistryModel, settings: VoiceSettings): Promise<Buffer> {
  const max = model.limits?.maxCharactersPerRequest;
  if (speechRoute(model) === 'text-to-speech' || !max) {
    return soundOf(await elevenLabsSpeech(apiKey, voiceId, {
      text, model_id: model.id, voice_settings: { stability: settings.stability, similarity_boost: settings.similarity },
    }));
  }
  const clips: Buffer[] = [];
  for (const part of speechParts(text, max)) {
    clips.push(await soundOf(await elevenLabsDialogue(apiKey, {
      inputs: [{ text: part, voice_id: voiceId }], model_id: model.id, settings: { stability: settings.stability, similarity: settings.similarity },
    })));
  }
  // MP3 frames can follow one another: the parts in order are one clip.
  return Buffer.concat(clips);
}

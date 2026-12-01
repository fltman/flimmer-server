/**
 * THE REGISTER of Flimmer's AI services and models (one list
 * governs the key fields, the model lists, the estimates, the paid dialog, the agent API and
 * the manual). The data is `model-registry.json`, beside this file, and nowhere else: the
 * provider tables in `services/ai/*` are built from it, the lip-sync, upscale, voice and text
 * models are read from it, and `test/model-registry.test.ts` fails on a price or a model id
 * written anywhere else. The Flimmer app carries the services part (names, uses, tried,
 * terms) for its key fields, and its tests compare it with this file.
 *
 * A SERVICE is a provider with a key: its name, the environment variables its key is read
 * from, what it is used for (`uses`, each with whose key it runs on and whether it has answered
 * a real call), whether it has answered one at all (`tried`, with the evidence), its terms as
 * shown where its key is entered (rule 8), and the price list it publishes (`priceList`).
 *
 * A MODEL is one id at one service, with its kind, its fixed parameters (`limits`), `tried`,
 * and its price. A price is KNOWN only when it is the provider's own unit price, word for word,
 * times a quantity the call itself fixes: seconds, a resolution's step, megapixels, characters,
 * or one picture or clip (2026-11-19). The register writes it as
 *   {amount, currency: "USD", per, rule, source: {url, date, quote}, …how it is reckoned}
 * `rule` is the provider's own words for how it bills; `source` the page it was read on, the day
 * and the price word for word (`quote`: byte for byte from the page's raw HTML as read that day;
 * for a known price always, markup and all). A price reckoned from tokens, compute time or an estimate ("approximately") is
 * UNKNOWN: `price: null`, with what the page says in `priceUnknown` {why, source}. Nothing is
 * locked to make a price come out. `reckon` works a price out for one call and says which rule
 * and which parameters it used.
 *
 * `GET /api/ai/models` states a price in the shape the sibling apps share:
 *   known    {amount, currency: "USD", per, source, asOf, …}   (`apiPrice`: source is the page's
 *            address, asOf its day, and rule, quote and the reckoning fields beside them)
 *   unknown  null
 * A model at a service with a price list and no price of the register's gets the price that
 * list states for it, with the list as its source (`fal-api`, `openrouter-api`) and the day it
 * was fetched as its date: `effectivePrice`.
 */
import registry from './model-registry.json' with { type: 'json' };

/** `portrait`: a talking portrait (a still picture and a sound make a film: Hedra). */
export type ModelKind = 'image' | 'video' | 'audio' | 'text' | 'voice' | 'lipsync' | 'upscale' | 'portrait';
export type ServiceId = 'fal' | 'openrouter' | 'openai' | 'elevenlabs' | 'anthropic' | 'xai' | 'google' | 'berget' | 'grunden' | 'hedra' | 'ollama';
export type PriceList = 'fal-api' | 'openrouter-api';

/**
 * What a price is per: `image`, `megapixel`, `second` (of film), `minute` (of film), `clip`,
 * `request`, `1000 characters`; a list's price also `token`-free units only (`listedToPrice`).
 */
export type PricePer = 'image' | 'megapixel' | 'second' | 'minute' | 'clip' | 'request' | '1000 characters';

/** Where a price of the register was read: the page, the day, and the price word for word. */
export interface PriceReading {
  url: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Word for word from the page as it was saved: byte for byte in its raw HTML (always for a known price; an unknown one's where its page was saved). */
  quote: string;
}

/**
 * How a price is reckoned beyond `amount` per `per`. Each is the provider's own rule:
 *  - `roundUp`: the page says a price per megapixel counts every started megapixel (FLUX, Qwen);
 *    Flimmer counts every started one for every price per megapixel (SD 3.5 too), as an upper
 *    bound (`bound: "atMost"`);
 *  - `includedSeconds` + `extraPerSecond`: a clip's price covers its first seconds, every second
 *    after them costs `extraPerSecond` (Kling);
 *  - `upToSeconds` + `thenPerSecond`: a clip up to that length costs `amount`, a longer one
 *    `thenPerSecond` for every second of it (LatentSync);
 *  - `byAudio`: the price follows the call's audio (Veo 3), `byResolution` its resolution (Wan
 *    2.5, Hedra); `call` says what Flimmer's call sends when the request names nothing, and
 *    `amount` is the price at that;
 *  - `resolutionFromSize`: the call's resolution follows the size asked for (Wan 2.5):
 *    the smallest step of `byResolution` that is at least the size's shorter side (1280 × 720 is
 *    720p, 1024 × 1024 1080p), else the largest (`resolutionForSize`); `call.resolution` is then
 *    what is sent when the request names no size (fal's own default);
 *  - `referencePictures`: the price is the page's endpoint's, which a call reaches only with
 *    (true) or only without (false) reference pictures; the other call goes to another
 *    endpoint whose price was not read, and is unknown.
 */
export interface PriceReckoning {
  roundUp?: boolean;
  includedSeconds?: number;
  extraPerSecond?: number;
  upToSeconds?: number;
  thenPerSecond?: number;
  byAudio?: { off: number; on: number };
  byResolution?: Record<string, number>;
  call?: { audio?: boolean; resolution?: string };
  resolutionFromSize?: boolean;
  referencePictures?: boolean;
}

/**
 * The step of `steps` (`480p`, `720p`, `1080p`: fal's schema for Wan 2.5, `resolution` enum) a
 * size is asked for at: the smallest that is at least its shorter side, else the largest; null
 * without a size or steps. 1280 × 720 and 720 × 1280 are 720p, 1024 × 1024 is 1080p.
 */
export function resolutionForSize(steps: Record<string, number> | string[] | undefined, width?: number, height?: number): string | null {
  const names = Array.isArray(steps) ? steps : Object.keys(steps ?? {});
  const lines = names.map((name) => ({ name, lines: Number.parseInt(name, 10) })).filter((s) => /^\d+p$/.test(s.name) && s.lines > 0)
    .sort((a, b) => a.lines - b.lines);
  if (!lines.length || !(typeof width === 'number' && width > 0) || !(typeof height === 'number' && height > 0)) return null;
  const shorter = Math.min(width, height);
  return (lines.find((s) => s.lines >= shorter) ?? lines[lines.length - 1]).name;
}

/** A price as the register writes it (model-registry.json). */
export interface RegisterPrice extends PriceReckoning {
  amount: number;
  currency: 'USD';
  per: PricePer;
  /** The provider's own words for how it bills, word for word. */
  rule: string;
  source: PriceReading;
  /** What else the page shows that bears on the price (ElevenLabs: the plan table). */
  note?: string;
  /**
   * The provider's route the price is for, where the page prices one route and not another
   * (ElevenLabs: `text-to-speech`). The price is known only for a call that goes there
   * (services/elevenlabs.ts `speechRoute`); a model Flimmer sends elsewhere is unknown (Eleven v4:
   * Text to Dialogue, which has no listed price; a design decision, 2026-11-19).
   */
  endpoint?: string;
}

/** Why a model's price is unknown, and what its page says. */
export interface UnknownPrice {
  why: string;
  source: PriceReading;
}

/** A price in the shared shape, as the API states it. `per`: as `PricePer`. */
export interface Price extends PriceReckoning {
  amount: number;
  currency: 'USD';
  per: string;
  /** The page's address (a register price), the list (`fal-api`, `openrouter-api`) or `environment`. */
  source: string;
  /**
   * The day the price was read at its source (YYYY-MM-DD). Null only for `source:
   * "environment"`: the operator's own entry (`OPENROUTER_EXTRA_MODELS`), which has no date.
   */
  asOf: string | null;
  /** A register price: the provider's words for how it bills, and the price word for word. */
  rule?: string;
  quote?: string;
  /** `atMost`: the amount is an upper bound, not the price (a price per megapixel: `MEGAPIXEL_BOUND`). */
  bound?: PriceBound;
}

/**
 * `atMost`: what `reckon` works out is the most the call can cost, and the real price may be
 * lower (2026-11-19). A price per megapixel is one: fal's pages
 * do not say what a megapixel is, so Flimmer counts 10^6 pixels and every started one.
 */
export type PriceBound = 'atMost';

/** Why a price per megapixel is an upper bound, in the words the app's notice says too. */
export const MEGAPIXEL_BOUND = 'fal does not define a megapixel: Flimmer counts 10^6 pixels and rounds up to whole megapixels, so the real price may be lower.';
/**
 * The same for a price whose page says nothing of rounding (SD 3.5): the bound is rounded up,
 * and the amount without rounding (`unrounded`) is said beside it.
 */
export const MEGAPIXEL_UNROUNDED = 'fal does not say how a megapixel is counted or rounded: Flimmer counts 10^6 pixels; the upper bound is rounded up to whole megapixels, and the amount without rounding is said beside it. The real price may be lower.';

export interface ServiceUse {
  kind: ModelKind;
  /**
   * `workspace`: a workspace's stored key is used for it (else the server's); `server`: only the
   * server's own key; `none`: no key at all (a local model server on this Mac).
   */
  key: 'workspace' | 'server' | 'none';
  tried: boolean;
  evidence?: string;
}

export interface ServiceTerms {
  summary: string;
  links: { title: string; url: string }[];
  source: string;
}

export interface Service {
  id: ServiceId;
  name: string;
  env: string[];
  uses: ServiceUse[];
  tried: boolean;
  terms: ServiceTerms | null;
  priceList: PriceList | null;
  /**
   * A model server on this Mac (Ollama). Offered only in local mode, and
   * a model of it only once it has passed Flimmer's own evaluation (rule 3 and 6):
   * `evaluatedModels`, empty until then.
   */
  local?: boolean;
  evaluatedModels?: string[];
}

export interface Dimension { label: string; width: number; height: number }

export interface ModelLimits {
  maxWidth?: number;
  maxHeight?: number;
  supportsSeed?: boolean;
  supportsNegativePrompt?: boolean;
  dimensions?: Dimension[];
  maxDuration?: number;
  defaultDuration?: number;
  /** The lengths the model takes, in seconds; absent when any whole number up to `maxDuration` is taken. */
  durations?: number[];
  /** The shortest length it takes (Gemini Omni: 3 s); absent when 1 s is. */
  minDuration?: number;
  /** The length cannot be chosen: the model has no field for it (fal's Ovi), and none is sent. */
  fixedDuration?: boolean;
  supportsImageToVideo?: boolean;
  /** A video model that cannot run without a start picture (fal's image-to-video endpoints). */
  imageRequired?: boolean;
  /**
   * How many reference pictures an image model takes. Absent or 0: none, and a reference is
   * not offered with it (a text-to-image endpoint has no field for one: the providers' documentation).
   */
  referenceImages?: number;
  /** An image model that cannot run without a reference picture (FLUX Kontext). */
  referenceRequired?: boolean;
  /**
   * The sound can be turned off (Veo 3: `generate_audio`, sent from the request's optional
   * `generateAudio`; absent, on, fal's default). Its price follows it (`byAudio`).
   */
  audioChoice?: boolean;
  /** Text longer than this is sent in parts of at most this many characters (ElevenLabs v4). */
  maxCharactersPerRequest?: number;
  scales?: number[];
}

export interface RegistryModel {
  provider: ServiceId;
  id: string;
  kind: ModelKind;
  name: string;
  description?: string;
  price: RegisterPrice | null;
  /** Why the price is unknown, with what the page says; set where `price` is null. */
  priceUnknown?: UnknownPrice;
  priceNote?: string;
  tried: boolean;
  evidence?: string;
  roles?: string[];
  limits?: ModelLimits;
}

export const SERVICES: readonly Service[] = Object.freeze(registry.services as Service[]);
export const MODELS: readonly RegistryModel[] = Object.freeze(registry.models as RegistryModel[]);

export function service(id: ServiceId): Service {
  const found = SERVICES.find((s) => s.id === id);
  if (!found) throw new Error(`No service ${id} in the register`);
  return found;
}

/** The register's models of a kind, optionally at one service. */
export function modelsOf(kind: ModelKind, provider?: ServiceId): RegistryModel[] {
  return MODELS.filter((m) => m.kind === kind && (provider === undefined || m.provider === provider));
}

export function registryModel(id: string, provider?: ServiceId): RegistryModel | undefined {
  return MODELS.find((m) => m.id === id && (provider === undefined || m.provider === provider));
}

/** The model of a kind that has `role` at a service (`text`, `vision`, `listening`). */
export function modelWithRole(role: string, provider: ServiceId): RegistryModel {
  const found = MODELS.find((m) => m.provider === provider && m.roles?.includes(role));
  if (!found) throw new Error(`No ${provider} model with the role ${role} in the register`);
  return found;
}

// ------------------------------------------------------------------
// Prices from a service's own price list
// ------------------------------------------------------------------

/** What a price list says for one model: its unit price, unit and currency, and when it was fetched. */
export interface ListedPrice {
  unitPrice: number;
  unit: string;
  currency?: string;
  /** ISO 8601. */
  fetchedAt: string;
}

/**
 * The units of fal's and OpenRouter's lists, as the shared `per`. A unit not named here (a
 * megapixel, a token) is not a price of a picture or a clip: unknown.
 */
const PER: Record<string, string> = { image: 'image', images: 'image', second: 'second', seconds: 'second', video: 'clip', generation: 'clip', request: 'request' };

/** A listed price in the shared shape, or null when it is none Flimmer can use. */
export function listedToPrice(listed: ListedPrice | null | undefined, list: PriceList): Price | null {
  if (!listed || typeof listed.unitPrice !== 'number' || !Number.isFinite(listed.unitPrice) || listed.unitPrice < 0) return null;
  // A price in another currency is never read as dollars.
  if (listed.currency && listed.currency.toUpperCase() !== 'USD') return null;
  const per = PER[listed.unit?.toLowerCase?.() ?? ''];
  if (!per) return null;
  const day = /^\d{4}-\d{2}-\d{2}/.exec(listed.fetchedAt ?? '')?.[0];
  if (!day) return null;
  return { amount: listed.unitPrice, currency: 'USD', per, source: list, asOf: day };
}

/** How a price list is asked for a model's price (wired up in services/ai: the caches). */
export type PriceLookup = (list: PriceList, modelId: string) => ListedPrice | null;

/** A register price as the API states it: the page's address as `source`, its day as `asOf`. */
export function apiPrice(price: RegisterPrice): Price {
  const { source, note: _note, ...rest } = price;
  return { ...rest, source: source.url, asOf: source.date, quote: source.quote, ...boundOf(price) };
}

/** `{bound: "atMost"}` for a price whose amount for a call is an upper bound (per megapixel), else nothing. */
export function boundOf(price: Pick<Price, 'per'> | null | undefined): { bound?: PriceBound } {
  return price?.per === 'megapixel' ? { bound: 'atMost' } : {};
}

/**
 * A model's price as Flimmer states it now: the register's own, else what the service's price
 * list says, else unknown (null). Never a stand-in.
 */
export function effectivePrice(model: Pick<RegistryModel, 'id' | 'provider' | 'price'>, lookup: PriceLookup): Price | null {
  if (model.price) return apiPrice(model.price);
  const list = SERVICES.find((s) => s.id === model.provider)?.priceList;
  if (!list) return null;
  return listedToPrice(lookup(list, model.id), list);
}

/** What one call is, as far as its price goes. Absent: the call does not say (and a price that needs it is unknown). */
export interface PriceCall {
  images?: number;
  width?: number;
  height?: number;
  seconds?: number;
  characters?: number;
  /** Whether sound is made (Veo 3's `generate_audio`); absent: the price's `call.audio`. */
  audio?: boolean;
  /** The resolution asked for (`720p`); absent: the price's `call.resolution`. */
  resolution?: string;
  /** How many reference pictures go with the call (0: none). */
  referencePictures?: number;
}

/**
 * A price worked out for one call: the amount, the provider's rule and the parameters it was
 * worked out from; `bound: "atMost"` when the amount is the most it can be (a price per megapixel).
 */
export interface Reckoned {
  amount: number;
  rule: string | null;
  parameters: Record<string, number | string | boolean>;
  bound?: PriceBound;
  /**
   * A price per megapixel whose page says nothing of rounding (no `roundUp`: SD 3.5): what the
   * call comes to without rounding, said beside the bound; sums and batches use the bound.
   */
  unrounded?: number;
}

/**
 * A megapixel is counted as 10^6 pixels, and every started one counts: no page of
 * fal's defines it, so this is the reading that costs the most, and the amount is "at most".
 */
export const PIXELS_PER_MEGAPIXEL = 1_000_000;

const positive = (n: number | undefined) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null);
/** Cents are kept exact: 5 × 0.28 is 1.4, not 1.4000000000000001. */
const exact = (n: number) => Math.round(n * 1e9) / 1e9;

/**
 * `price` for one call, with the rule and the parameters used; null when it cannot be said
 * (no price; a quantity the price needs that the call does not state; a call the price is not
 * for: an audio or resolution it has no price for, or reference pictures where the page's
 * endpoint takes none).
 */
export function reckon(price: Price | null, call: PriceCall): Reckoned | null {
  if (!price || !Number.isFinite(price.amount) || price.amount < 0) return null;
  const parameters: Record<string, number | string | boolean> = {};
  if (price.referencePictures !== undefined) {
    const refs = Math.max(0, call.referencePictures ?? 0);
    if ((refs > 0) !== price.referencePictures) return null;
    parameters.referencePictures = refs;
  }
  let unit = price.amount;
  if (price.byAudio) {
    const audio = call.audio ?? price.call?.audio;
    if (audio === undefined) return null;
    unit = audio ? price.byAudio.on : price.byAudio.off;
    parameters.audio = audio;
  } else if (price.byResolution) {
    const fromSize = price.resolutionFromSize ? resolutionForSize(price.byResolution, call.width, call.height) : null;
    const resolution = call.resolution ?? fromSize ?? price.call?.resolution;
    const atIt = resolution === undefined ? undefined : price.byResolution[resolution];
    if (resolution === undefined || atIt === undefined) return null;
    unit = atIt;
    parameters.resolution = resolution;
  }
  parameters.unitPrice = unit;
  const done = (amount: number): Reckoned => ({ amount: exact(amount), rule: price.rule ?? null, parameters });
  switch (price.per) {
    case 'image': {
      const n = positive(call.images); if (n === null) return null;
      parameters.images = n;
      return done(unit * n);
    }
    case 'megapixel': {
      const n = positive(call.images), w = positive(call.width), h = positive(call.height);
      if (n === null || w === null || h === null) return null;
      // Every started megapixel counts, whether the page says so (FLUX, Qwen: `roundUp`) or not
      // (SD 3.5): the amount is then the most the call can cost.
      const megapixels = (w * h) / PIXELS_PER_MEGAPIXEL;
      const billed = Math.ceil(exact(megapixels));
      Object.assign(parameters, { images: n, width: w, height: h, megapixels: exact(megapixels), billedMegapixels: billed });
      const reckoned: Reckoned = { ...done(unit * billed * n), bound: 'atMost' };
      // The page says nothing of rounding: the amount without it, beside the bound.
      if (!price.roundUp) reckoned.unrounded = exact(unit * exact(megapixels) * n);
      return reckoned;
    }
    case 'second': {
      const s = positive(call.seconds); if (s === null) return null;
      parameters.seconds = s;
      return done(unit * s);
    }
    case 'minute': {
      const s = positive(call.seconds); if (s === null) return null;
      parameters.seconds = s;
      return done((unit * s) / 60);
    }
    case 'clip': case 'request': {
      if (price.includedSeconds !== undefined && price.extraPerSecond !== undefined) {
        const s = positive(call.seconds); if (s === null) return null;
        const extra = Math.max(0, s - price.includedSeconds);
        Object.assign(parameters, { seconds: s, includedSeconds: price.includedSeconds, extraSeconds: exact(extra), extraPerSecond: price.extraPerSecond });
        return done(unit + extra * price.extraPerSecond);
      }
      if (price.upToSeconds !== undefined && price.thenPerSecond !== undefined) {
        const s = positive(call.seconds); if (s === null) return null;
        Object.assign(parameters, { seconds: s, upToSeconds: price.upToSeconds });
        if (s <= price.upToSeconds) return done(unit);
        parameters.thenPerSecond = price.thenPerSecond;
        return done(s * price.thenPerSecond);
      }
      return done(unit);
    }
    case '1000 characters': {
      const c = positive(call.characters); if (c === null) return null;
      parameters.characters = c;
      return done((unit * c) / 1000);
    }
    default:
      return null;
  }
}

/** What `count` images, or a clip of `seconds`, cost at `price` (`reckon`'s amount); null when it cannot be said. */
export function costAt(price: Price | null, options: PriceCall): number | null {
  return reckon(price, options)?.amount ?? null;
}

/**
 * The fields of a model in `/api/ai/models`: `price` in the shared shape (null when unknown),
 * and the older per-unit fields an app from before the register reads (`costPerImage`,
 * `costPerGeneration`, `costPerSecond`, `priceSource`, `priceAsOf`, `priceFetchedAt`), made
 * from the same price. A model without a known price has none of the older fields.
 */
export function priceFields(price: Price | null, fetchedAt?: string): Record<string, unknown> {
  if (!price) return { price: null };
  // The older fields only where one number is the price (an app from before reads them alone):
  // not for a price that follows the call's audio or resolution, its length past a first part,
  // or its reference pictures.
  const plain = !price.byAudio && !price.byResolution && price.includedSeconds === undefined && price.upToSeconds === undefined
    && price.referencePictures === undefined;
  const unit = !plain ? {}
    : price.per === 'image' ? { costPerImage: price.amount }
    : price.per === 'second' ? { costPerSecond: price.amount }
    : price.per === 'clip' || price.per === 'request' ? { costPerGeneration: price.amount } : {};
  return { price, ...unit, priceSource: price.source, priceAsOf: price.asOf, ...(fetchedAt ? { priceFetchedAt: fetchedAt } : {}) };
}

/** The nearest length the model takes (the shorter one on a tie); the length itself when any is taken. */
export function allowedDuration(limits: ModelLimits | undefined, seconds: number): number {
  const durations = limits?.durations;
  if (!durations?.length) return Math.max(seconds, limits?.minDuration ?? 0);
  return [...durations].sort((a, b) => Math.abs(a - seconds) - Math.abs(b - seconds) || a - b)[0];
}

/**
 * The pictures a register model takes with a request: how many (`max`, 0 for none) and whether
 * it needs one. Null for a model that is not the register's (a custom or discovered one):
 * Flimmer knows nothing of its fields, and nothing is refused for it.
 *  - an image model: reference pictures (`referenceImages`, `referenceRequired`);
 *  - a video model: the start picture (`supportsImageToVideo`, `imageRequired`).
 */
export function pictureRule(modelId: string, kind: 'image' | 'video'): { max: number; required: boolean } | null {
  const model = MODELS.find((m) => m.id === modelId && m.kind === kind);
  if (!model) return null;
  const limits = model.limits ?? {};
  return kind === 'image'
    ? { max: limits.referenceImages ?? 0, required: limits.referenceRequired ?? false }
    : { max: limits.supportsImageToVideo ? 1 : 0, required: limits.imageRequired ?? false };
}

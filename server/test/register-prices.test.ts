/**
 * The register's prices (lib/model-registry.json), as read on the providers' public pages on 2026-11-19:
 *  - every price and every unknown price has its page's address, the day and the provider's words
 *    (`quote`), and every amount, length and resolution of the price stands in that quote;
 *  - a known price has its rule (the provider's own words), and the amount is the price of what
 *    Flimmer's call sends;
 *  - and each rule works the price out from what the call itself fixes: Veo 3 by its sound,
 *    Wan 2.5 by its resolution, LatentSync up to 40 s and then per second, FLUX and Qwen per
 *    started megapixel, Kling for 5 s and then per second, and the rest.
 * The numbers each test needs are written in the test itself; no provider page is stored here.
 *
 * No database, no network, no provider.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, { NODE_ENV: 'test', FLIMMER_NO_DOTENV: '1', FAL_KEY: '', FAL_API_KEY: '', OPENROUTER_API_KEY: '' });

const { MODELS, MEGAPIXEL_BOUND, MEGAPIXEL_UNROUNDED, apiPrice, reckon, costAt, resolutionForSize } = await import('../src/lib/model-registry.js');
type RegistryModel = (typeof MODELS)[number];
const { FalVideoProvider, falVideoCall } = await import('../src/services/ai/video-providers.js');
const { FalProvider } = await import('../src/services/ai/fal-provider.js');
const { imageCostBound, lipsyncCost, plainModels, portraitCost } = await import('../src/services/ai/registry-models.js');
const { forgetFalPricesForTest } = await import('../src/services/ai/fal-pricing.js');
const { VOICE_MODELS, speechRoute } = await import('../src/services/elevenlabs.js');
const { replaceProviderTransportForTests } = await import('../src/lib/provider-hosts.js');

const DAY = '2026-11-19';

/** A quote's text: the tags (and React's `<!-- -->`) out, runs of spaces as one, as a browser shows it. */
const textOf = (html: Buffer | string) => html.toString().replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');

/** Every way the page may write `n` dollars: "$0.2", "$0.20", "$3", and in cents "5¢", "2.5¢". */
function amountIn(n: number, html: string): boolean {
  const quote = textOf(html);
  const esc = (s: string) => s.replace(/[.$]/g, '\\$&');
  const dollars = new Set([String(n), n.toFixed(2), n.toFixed(3), n.toFixed(4), n.toFixed(5)]);
  if ([...dollars].some((d) => new RegExp(`\\$${esc(d)}(?![0-9])`).test(quote))) return true;
  const cents = String(Math.round(n * 100 * 10_000) / 10_000);
  return new RegExp(`(?<![0-9.])${esc(cents)}¢`).test(quote);
}

/** What is wrong with a model's price or unknown price, as sentences; empty when nothing is. */
function priceProblems(m: Pick<RegistryModel, 'id' | 'price' | 'priceUnknown'>): string[] {
  const problems: string[] = [];
  const read = m.price?.source ?? m.priceUnknown?.source;
  if (!m.price && !m.priceUnknown) return [`${m.id}: neither a price nor why it is unknown`];
  if (!read?.url || !/^https:\/\/\S+$/.test(read.url)) problems.push(`${m.id}: no address`);
  if (!read?.date || !/^\d{4}-\d{2}-\d{2}$/.test(read.date)) problems.push(`${m.id}: no date`);
  if (!read?.quote) problems.push(`${m.id}: no quote`);
  if (problems.length) return problems;
  const quote = read!.quote;
  const p = m.price;
  if (p) {
    if (!p.rule) problems.push(`${m.id}: no rule`);
    const amounts = [p.amount, p.extraPerSecond, p.thenPerSecond, ...Object.values(p.byAudio ?? {}), ...Object.values(p.byResolution ?? {})]
      .filter((n): n is number => typeof n === 'number');
    for (const n of amounts) if (!amountIn(n, quote)) problems.push(`${m.id}: ${n} is not in the quote`);
    for (const n of [p.includedSeconds, p.upToSeconds]) {
      if (typeof n === 'number' && !new RegExp(`(?<![0-9.$])${n}(?![0-9.])`).test(textOf(quote))) problems.push(`${m.id}: ${n} s is not in the quote`);
    }
    for (const r of Object.keys(p.byResolution ?? {})) if (!quote.includes(r)) problems.push(`${m.id}: ${r} is not in the quote`);
    if (p.byAudio || p.byResolution) {
      const at = p.byAudio ? (p.call?.audio === undefined ? undefined : p.byAudio[p.call.audio ? 'on' : 'off'])
        : p.call?.resolution === undefined ? undefined : p.byResolution![p.call.resolution];
      if (at !== p.amount) problems.push(`${m.id}: the amount is not the price of what Flimmer's call sends`);
    }
  }
  return problems;
}

test('every price of the register has its page, the day and the price word for word, and every amount stands in the quote', () => {
  assert.equal(MODELS.length, 30);
  for (const m of MODELS) {
    assert.deepEqual(priceProblems(m), [], m.id);
    assert.equal((m.price?.source ?? m.priceUnknown?.source)?.date, DAY, `${m.id}: read on ${DAY}`);
  }
  assert.equal(MODELS.filter((m) => m.price).length, 19);
  assert.equal(MODELS.filter((m) => m.priceUnknown).length, 11);
});

test('a quote keeps the provider\'s own markup, and reads as the page does', () => {
  // What fal renders server side keeps React's markers between the words: the quote keeps them too.
  const sd = MODELS.find((m) => m.id === 'fal-ai/stable-diffusion-v35-large')!.price!;
  assert.ok(sd.source.quote.includes('$<!-- -->0.065'));
  assert.equal(textOf(sd.source.quote), 'Your request will cost $0.065 per megapixel.');
});

test('a price without an address, a date or a quote fails, and so does an amount the quote does not have', () => {
  const kling = MODELS.find((m) => m.id === 'fal-ai/kling-video/v2/master/image-to-video')!;
  const veo = MODELS.find((m) => m.id === 'fal-ai/veo3/image-to-video')!;
  const flux = MODELS.find((m) => m.id === 'fal-ai/flux/dev')!;
  const omni = MODELS.find((m) => m.id === 'gemini-omni-1.2-flash')!;
  const withSource = (m: RegistryModel, source: Record<string, unknown>) => ({ ...m, price: { ...m.price!, source: { ...m.price!.source, ...source } } });
  assert.match(priceProblems(withSource(kling, { url: '' })).join(), /no address/);
  assert.match(priceProblems(withSource(kling, { date: undefined })).join(), /no date/);
  assert.match(priceProblems(withSource(kling, { quote: '' })).join(), /no quote/);
  assert.match(priceProblems({ ...kling, price: { ...kling.price!, extraPerSecond: 0.29 } }).join(), /0\.29 is not in the quote/);
  assert.match(priceProblems({ ...veo, price: { ...veo.price!, byAudio: { off: 0.2, on: 0.45 } } }).join(), /0\.45 is not in the quote/);
  assert.match(priceProblems({ ...flux, price: { ...flux.price!, amount: 0.25 } }).join(), /0\.25 is not in the quote/);
  // The spelling of the page stays: "aditional" is Kling's own.
  assert.ok(kling.price!.source.quote.includes('aditional') && kling.price!.rule.includes('aditional'));
  // An unknown price without its quote.
  assert.match(priceProblems({ ...omni, priceUnknown: { ...omni.priceUnknown!, source: { ...omni.priceUnknown!.source, quote: '' } } }).join(), /no quote/);
  // Veo 3's price is not endpointBilling's 0.4 alone: the amount is the price of the sound Flimmer sends.
  assert.match(priceProblems({ ...veo, price: { ...veo.price!, call: { audio: false } } }).join(), /what Flimmer's call sends/);
});

const price = (id: string) => apiPrice(MODELS.find((m) => m.id === id)!.price!);

test('Veo 3: $0.20 a second with the sound off and $0.40 with it on, by the call\'s own audio', () => {
  const veo = price('fal-ai/veo3/image-to-video');
  assert.deepEqual(reckon(veo, { seconds: 8, audio: false }),
    { amount: 1.6, rule: 'For every second of video you generated, you will be charged $0.20 (audio off) or $0.40 (audio on).', parameters: { audio: false, unitPrice: 0.2, seconds: 8 } });
  assert.equal(costAt(veo, { seconds: 8, audio: true }), 3.2);
  assert.equal(costAt(veo, { seconds: 5, audio: true }), 2, 'the page\'s own example: 5 s with sound, $2');
  // The call: Flimmer sends generate_audio, on unless the request says off, and the price follows it.
  assert.deepEqual(falVideoCall({ model: 'fal-ai/veo3/image-to-video' }), { audio: true });
  assert.deepEqual(falVideoCall({ model: 'fal-ai/veo3/image-to-video', generateAudio: false }), { audio: false });
  const videos = new FalVideoProvider();
  const call = { model: 'fal-ai/veo3/image-to-video', prompt: 'x', width: 1280, height: 720, duration: 8 };
  forgetFalPricesForTest();
  assert.equal(videos.estimateVideoCost(call), 3.2, 'sound on, as fal\'s default and Flimmer\'s call');
  assert.equal(videos.estimateVideoCost({ ...call, generateAudio: false }), 1.6);
  assert.equal(videos.estimateVideoCost({ ...call, generateAudio: true, duration: 4 }), 1.6);
  // What the API says: the rule, the source, both prices and the call's sound; no older per-second field beside it.
  const listed = videos.getVideoModels().find((m) => m.id === 'fal-ai/veo3/image-to-video')!;
  assert.equal(listed.price?.source, 'https://fal.ai/models/fal-ai/veo3/image-to-video');
  assert.equal(listed.price?.asOf, DAY);
  assert.deepEqual(listed.price?.byAudio, { off: 0.2, on: 0.4 });
  assert.equal(listed.costPerSecond, undefined, 'an app from before would read one number for both');
});

test('Wan 2.5 at the project\'s resolution: 1280 × 720 is 720p, sent and priced so', () => {
  const wan = price('fal-ai/wan-25-preview/text-to-video');
  assert.equal(costAt(wan, { seconds: 5, resolution: '480p' }), 0.25);
  assert.equal(costAt(wan, { seconds: 10, resolution: '720p' }), 1);
  assert.equal(costAt(wan, { seconds: 10, resolution: '1080p' }), 1.5);
  assert.equal(costAt(wan, { seconds: 5, resolution: '4K' }), null, 'a resolution the page has no price for');
  // The size's step of fal's schema (resolution: 480p, 720p, 1080p): the smallest at least its shorter side.
  assert.equal(wan.resolutionFromSize, true);
  assert.equal(costAt(wan, { seconds: 10, width: 1280, height: 720 }), 1);
  assert.deepEqual(reckon(wan, { seconds: 10, width: 720, height: 1280 })!.parameters, { resolution: '720p', unitPrice: 0.1, seconds: 10 });
  assert.equal(costAt(wan, { seconds: 10, width: 1024, height: 1024 }), 1.5, '1024 is more than 720: 1080p');
  assert.equal(costAt(wan, { seconds: 10, width: 640, height: 360 }), 0.5, '480p');
  assert.equal(costAt(wan, { seconds: 10 }), 1.5, 'no size: fal\'s default');
  assert.equal(resolutionForSize({ '480p': 1, '720p': 1, '1080p': 1 }, 3840, 2160), '1080p', 'larger than every step: the largest');
  assert.equal(resolutionForSize(['480p', '720p', '1080p'], 1920, 1080), '1080p');
  assert.equal(resolutionForSize(['480p', '720p', '1080p'], undefined, 720), null);
  // The call: what is sent is what is priced.
  const wanId = 'fal-ai/wan-25-preview/text-to-video';
  assert.deepEqual(falVideoCall({ model: wanId, width: 1280, height: 720 }), { resolution: '720p' });
  assert.deepEqual(falVideoCall({ model: wanId, width: 720, height: 1280 }), { resolution: '720p' });
  assert.deepEqual(falVideoCall({ model: wanId, width: 1024, height: 1024 }), { resolution: '1080p' });
  assert.deepEqual(falVideoCall({ model: wanId }), { resolution: '1080p' }, 'without a size, fal\'s default');
  const videos = new FalVideoProvider();
  assert.equal(videos.estimateVideoCost({ model: wanId, prompt: 'x', width: 1280, height: 720, duration: 10 }), 1, 'before: 1.5 at fal\'s default 1080p');
  assert.equal(videos.estimateVideoCost({ model: wanId, prompt: 'x', width: 1024, height: 1024, duration: 5 }), 0.75);
  // Hedra's resolution does not follow a size: it is the register's call.
  assert.equal(price('hedra-character-3').resolutionFromSize, undefined);
  assert.equal(costAt(price('hedra-character-3'), { seconds: 12, width: 1920, height: 1080 }), 0.6);
});

test('LatentSync: $0.20 up to 40 s, a longer video $0.005 a second', () => {
  const latent = price('fal-ai/latentsync');
  assert.equal(costAt(latent, { seconds: 12 }), 0.2);
  assert.equal(costAt(latent, { seconds: 40 }), 0.2);
  assert.equal(costAt(latent, { seconds: 41 }), 0.205);
  assert.equal(costAt(latent, { seconds: 120 }), 0.6);
  assert.equal(costAt(latent, {}), null, 'the length is needed');
  assert.equal(lipsyncCost('fal-ai/latentsync', 60), 0.3);
  // Sync Lipsync per minute of video.
  assert.equal(lipsyncCost('fal-ai/sync-lipsync/v2', 30), 1.5);
  assert.equal(lipsyncCost('fal-ai/sync-lipsync', 60), 0.7);
  assert.equal(lipsyncCost('nobody/lipsync', 60), null);
});

test('a price per megapixel is at most: 10^6 pixels a megapixel, every started one (FLUX, Qwen and SD 3.5), and only for the page\'s own endpoint', () => {
  const dev = price('fal-ai/flux/dev');
  const r = reckon(dev, { images: 1, width: 1024, height: 1024, referencePictures: 0 })!;
  assert.equal(r.amount, 0.05, '1 048 576 pixels are two started megapixels');
  assert.equal(r.bound, 'atMost', 'fal does not define a megapixel: the real price may be lower');
  assert.equal(dev.bound, 'atMost', 'the API says so beside the price');
  assert.match(MEGAPIXEL_BOUND, /10\^6 pixels and rounds up.*may be lower/);
  assert.deepEqual(r.parameters, { referencePictures: 0, unitPrice: 0.025, images: 1, width: 1024, height: 1024, megapixels: 1.048576, billedMegapixels: 2 });
  assert.equal(costAt(dev, { images: 3, width: 1000, height: 1000 }), 0.075, 'exactly one megapixel each');
  assert.equal(costAt(dev, { images: 1, width: 1024, height: 1024, referencePictures: 1 }), null, 'with a reference it goes to image-to-image, whose price was not read');
  assert.equal(costAt(price('fal-ai/flux/schnell'), { images: 1, width: 1344, height: 768 }), 0.006);
  assert.equal(costAt(price('fal-ai/flux-pro/v1.1'), { images: 2, width: 768, height: 1344 }), 0.16);
  assert.equal(costAt(price('fal-ai/qwen-image'), { images: 1, width: 1024, height: 1024 }), 0.04);
  // SD 3.5's page says no rounding; counted as every started megapixel too, the amount is the most it can be.
  const sd = reckon(price('fal-ai/stable-diffusion-v35-large'), { images: 1, width: 1024, height: 1024 })!;
  assert.equal(sd.amount, 0.13);
  assert.equal(sd.bound, 'atMost');
  assert.equal(sd.parameters.billedMegapixels, 2);
  // Its page says nothing of rounding: the amount without rounding is said beside the bound.
  assert.equal(sd.unrounded, 0.06815744);
  assert.equal(r.unrounded, undefined, 'FLUX Dev\'s page says it rounds up: no unrounded amount');
  assert.match(MEGAPIXEL_UNROUNDED, /does not say how a megapixel is counted or rounded/);
  // A price per picture, second or clip is the price: no bound.
  assert.equal(reckon(price('fal-ai/nano-banana'), { images: 1 })!.bound, undefined);
  assert.equal(price('fal-ai/nano-banana').bound, undefined);
  assert.equal(reckon(price('fal-ai/veo3/image-to-video'), { seconds: 8 })!.bound, undefined);
  assert.equal(costAt(dev, { images: 1 }), null, 'a price per megapixel needs the size');
  // Through the provider: the request's size, number and reference pictures.
  const fal = new FalProvider();
  assert.equal(fal.estimateCost({ model: 'fal-ai/flux/dev', numImages: 2, prompt: 'x', width: 1344, height: 768 }), 0.1);
  assert.equal(fal.estimateCost({ model: 'fal-ai/flux/dev', numImages: 1, prompt: 'x', width: 1024, height: 1024, referenceImageUrls: ['data:'] }), null);
  // The estimate's bound (the image route's estimatedCostBound, /api/ai/estimate's bound).
  assert.equal(imageCostBound('fal-ai/flux/dev'), 'atMost');
  assert.equal(imageCostBound('fal-ai/stable-diffusion-v35-large'), 'atMost');
  assert.equal(imageCostBound('fal-ai/nano-banana'), undefined);
  assert.equal(imageCostBound('nobody/model'), undefined);
  // Per picture: Kontext only with a reference (its page is the edit endpoint's), Nano Banana only without.
  assert.equal(fal.estimateCost({ model: 'fal-ai/flux-pro/kontext', numImages: 1, prompt: 'x', width: 1024, height: 1024, referenceImageUrls: ['data:'] }), 0.04);
  assert.equal(fal.estimateCost({ model: 'fal-ai/flux-pro/kontext', numImages: 1, prompt: 'x', width: 1024, height: 1024 }), null);
  assert.equal(fal.estimateCost({ model: 'fal-ai/nano-banana', numImages: 2, prompt: 'x', width: 1024, height: 1024 }), 0.0796);
  assert.equal(fal.estimateCost({ model: 'fal-ai/bytedance/seedream/v4/text-to-image', numImages: 3, prompt: 'x', width: 1024, height: 1024 }), 0.09);
});

test('Kling: $1.40 for 5 s and $0.28 for every second after them; the others by their own rules', async () => {
  const kling = price('fal-ai/kling-video/v2/master/image-to-video');
  assert.equal(costAt(kling, { seconds: 5 }), 1.4);
  assert.equal(costAt(kling, { seconds: 10 }), 2.8, 'the page\'s "10-second video: $2.80"');
  assert.deepEqual(reckon(kling, { seconds: 10 })!.parameters, { unitPrice: 1.4, seconds: 10, includedSeconds: 5, extraSeconds: 5, extraPerSecond: 0.28 });
  const videos = new FalVideoProvider();
  const call = (model: string, duration?: number) => ({ model, prompt: 'x', width: 1280, height: 720, duration });
  assert.equal(videos.estimateVideoCost(call('fal-ai/kling-video/v2/master/image-to-video', 7)), 1.4, '7 s is asked for as 5');
  assert.equal(videos.estimateVideoCost(call('fal-ai/kling-video/v2.5-turbo/pro/image-to-video', 10)), 0.7);
  assert.equal(videos.estimateVideoCost(call('fal-ai/kling-video/v1/standard/image-to-video', 10)), 0.45);
  assert.equal(videos.estimateVideoCost(call('fal-ai/ovi/image-to-video', 3)), 0.2, 'per video, whatever its length');
  // Unknown stays unknown: Omni's price per second is an estimate.
  assert.equal(new (await import('../src/services/ai/google-video-provider.js')).GoogleVideoProvider().estimateVideoCost(call('gemini-omni-1.2-flash', 8)), null);
});

test('Hedra at the resolution it is asked for, and ElevenLabs per 1 000 characters through Text to Speech only', () => {
  const hedra = price('hedra-character-3');
  assert.equal(costAt(hedra, { seconds: 12 }), 0.6, 'the call\'s 720p');
  assert.equal(costAt(hedra, { seconds: 12, resolution: '1080p' }), 0.75);
  assert.equal(costAt(hedra, { seconds: 12, resolution: '540p' }), 0.3);
  assert.equal(portraitCost('hedra-character-3', 12), 0.6);
  assert.equal(portraitCost('nobody/portrait', 12), null);
  const v2 = price('eleven_multilingual_v2');
  assert.equal(costAt(v2, { characters: 2_500 }), 0.2);
  assert.equal(costAt(v2, {}), null, 'the characters are needed');
  // The voice and lip-sync lists carry the price; the plan table is a note with its byte offsets.
  const lipsync = plainModels('lipsync');
  assert.deepEqual(lipsync.map((m) => m.id).sort(), ['fal-ai/latentsync', 'fal-ai/sync-lipsync', 'fal-ai/sync-lipsync/v2']);
  assert.ok(lipsync.every((m) => (m.price as { source?: string } | null)?.source?.startsWith('https://fal.ai/models/')));
  const v2model = MODELS.find((m) => m.id === 'eleven_multilingual_v2')!;
  assert.match(v2model.price!.note!, /all six plans.*byte offset 307156/);
  assert.equal(v2model.priceNote, undefined, 'the note that the price follows the plan is gone');
});

test('ElevenLabs: the price follows the route; Eleven v4 goes through Text to Dialogue, which has no listed price, and is unknown', () => {
  // Which call goes which way (services/elevenlabs.ts synthesizeSpeech; both voice-over and radio plays use it).
  assert.deepEqual(VOICE_MODELS.map((m) => [m.id, speechRoute(m)]), [['eleven_multilingual_v2', 'text-to-speech'], ['eleven_v4', 'text-to-dialogue']]);
  for (const m of VOICE_MODELS) {
    // Known only for the route the page prices, and only where the call goes there.
    if (speechRoute(m) === 'text-to-speech') assert.equal(m.price?.endpoint, 'text-to-speech', `${m.id}: priced for the route it takes`);
    else assert.equal(m.price, null, `${m.id}: no price for ${speechRoute(m)}`);
  }
  const v4 = MODELS.find((m) => m.id === 'eleven_v4')!;
  assert.match(v4.priceUnknown!.why, /^billed through Text to Dialogue, which has no listed price/);
  assert.equal(v4.priceUnknown!.source.url, 'https://elevenlabs.io/pricing/api');
  assert.ok(v4.priceUnknown!.source.quote.includes('Text to Speech $0.08 per 1,000 characters'), 'the quote is the page\'s Text to Speech price');
  // The API (local mode: ElevenLabs is offered only there): no price, and why; Multilingual v2 at its route's price.
  assert.equal(plainModels('voice').length, 0, 'ElevenLabs is not offered on a server');
  process.env.FLIMMER_MODE = 'local';
  try {
    const listed = plainModels('voice') as Array<{ id: string; price: { endpoint?: string; amount: number } | null; priceUnknown?: { why: string } }>;
    const byId = new Map(listed.map((m) => [m.id, m]));
    assert.equal(byId.get('eleven_v4')!.price, null);
    assert.match(byId.get('eleven_v4')!.priceUnknown!.why, /Text to Dialogue, which has no listed price/);
    assert.equal(byId.get('eleven_multilingual_v2')!.price!.amount, 0.08);
    assert.equal(byId.get('eleven_multilingual_v2')!.price!.endpoint, 'text-to-speech');
  } finally { delete process.env.FLIMMER_MODE; }
});

test('a generated picture whose cost fal does not state is logged at the register\'s bound and says so', async () => {
  let billing: string | null = null;
  const undo = replaceProviderTransportForTests(async (url) => {
    if (url.startsWith('https://api.fal.ai/v1/models/pricing')) return new Response('{}', { status: 404 });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (billing) headers['x-fal-billing-cost'] = billing;
    return new Response(JSON.stringify({ images: [{ url: 'https://v3.fal.media/files/x/a.png', width: 1024, height: 1024 }] }), { status: 200, headers });
  });
  try {
    forgetFalPricesForTest();
    const fal = new FalProvider();
    const params = { model: 'fal-ai/flux/dev', numImages: 1, prompt: 'x', width: 1024, height: 1024 };
    const bounded = await fal.generateImage(params, { apiKey: 'not-a-key-fal' });
    assert.deepEqual([bounded.cost, bounded.costBound], [0.05, 'atMost'], 'the register\'s price per megapixel: at most');
    // fal's own word for what it charged is the cost, without a bound.
    billing = '0.025';
    const stated = await fal.generateImage(params, { apiKey: 'not-a-key-fal' });
    assert.deepEqual([stated.cost, stated.costBound], [0.025, undefined]);
    // A price per picture is the price: no bound.
    billing = null;
    const nano = await fal.generateImage({ ...params, model: 'fal-ai/nano-banana' }, { apiKey: 'not-a-key-fal' });
    assert.deepEqual([nano.cost, nano.costBound], [0.0398, undefined]);
  } finally { undo(); forgetFalPricesForTest(); }
});

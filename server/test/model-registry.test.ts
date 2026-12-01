/**
 * THE REGISTER (lib/model-registry.ts and .json): its form, that every table, list and estimate
 * is made from it, that no price or register model id is written anywhere else in the server,
 * that what the provider rules removed stays removed, and that the "hidden until tried" list does not
 * come back. And the video lengths the register states are the ones sent.
 *
 * No database. No network: every provider request goes to a fake transport here, and the file
 * fails on any name lookup or socket that is not 127.0.0.1.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forbidNetwork } from './helpers/no-network.js';

Object.assign(process.env, {
  NODE_ENV: 'test', FLIMMER_NO_DOTENV: '1',
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '', ELEVENLABS_API_KEY: '',
  OPENROUTER_EXTRA_MODELS: '',
});
const network = forbidNetwork();
after(() => network.restore());

const { SERVICES, MODELS, listedToPrice, costAt, allowedDuration, priceFields, apiPrice } = await import('../src/lib/model-registry.js');
const { aiManager } = await import('../src/services/ai/index.js');
const { FalVideoProvider } = await import('../src/services/ai/video-providers.js');
const { LIPSYNC_MODELS } = await import('../src/lib/lipsync-models.js');
const { replaceProviderTransportForTests } = await import('../src/lib/provider-hosts.js');
const { replacePollWaitForTests } = await import('../src/lib/poll-wait.js');
const { KEY_PROVIDERS } = await import('../src/lib/provider-keys.js');

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sources(full) : /\.(ts|json)$/.test(e.name) ? [full] : [];
  });
}
/** The code of a file without its comments: a price or an id named in a comment is history, not a price. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const THE_REGISTER = new Set(['lib/model-registry.json', 'lib/model-registry.ts']);

// MARK: - The form

test('every service and model in the register has the form the sibling apps share', () => {
  const kinds = new Set(['image', 'video', 'audio', 'text', 'voice', 'lipsync', 'upscale', 'portrait']);
  assert.deepEqual(SERVICES.map((s) => s.id).sort(), ['anthropic', 'berget', 'elevenlabs', 'fal', 'google', 'grunden', 'hedra', 'ollama', 'openai', 'openrouter', 'xai']);
  for (const s of SERVICES) {
    // A local model server (Ollama) takes no key and is shown only once a model has passed the evaluation.
    if (s.local) {
      assert.deepEqual(s.env, [], s.id);
      assert.ok(s.uses.every((u) => u.key === 'none' && !u.tried), s.id);
      assert.ok(Array.isArray(s.evaluatedModels), s.id);
      continue;
    }
    assert.ok(s.name && s.env.length > 0, s.id);
    assert.ok((KEY_PROVIDERS as readonly string[]).includes(s.id), `${s.id} is a provider a key is read for`);
    assert.ok(s.uses.length > 0 && s.uses.every((u) => kinds.has(u.kind) && (u.key === 'workspace' || u.key === 'server')), s.id);
    assert.equal(s.tried, s.uses.some((u) => u.tried), `${s.id}: a service has answered a real call when one of its uses has`);
    for (const u of s.uses) if (u.tried) assert.ok(u.evidence && u.evidence.length > 20, `${s.id} ${u.kind}: tried, with the evidence`);
    if (s.terms) {
      assert.ok(s.terms.summary.length > 20 && s.terms.source.length > 10, s.id);
      for (const link of s.terms.links) assert.match(link.url, /^https:\/\/[a-z.]+\//, `${s.id}: ${link.url}`);
    }
  }
  const seen = new Set<string>();
  for (const m of MODELS) {
    assert.ok(SERVICES.some((s) => s.id === m.provider), `${m.id}: its service is in the register`);
    assert.ok(kinds.has(m.kind), m.id);
    assert.ok(SERVICES.find((s) => s.id === m.provider)!.uses.some((u) => u.kind === m.kind), `${m.id}: its service is used for ${m.kind}`);
    assert.ok(!seen.has(`${m.provider} ${m.id}`), `${m.id} twice`);
    seen.add(`${m.provider} ${m.id}`);
    assert.equal(typeof m.tried, 'boolean', m.id);
    if (m.tried) assert.ok(m.evidence, `${m.id}: tried, with the evidence`);
    // A fixed price only from a saved reading of the provider's own price page (its address,
    // the day and the price word for word: test/register-prices.test.ts holds the quotes against
    // the saved pages); an unknown one says why, with what the page says.
    if (m.price) {
      assert.match(m.price.source.url, /^https:\/\/[a-z.]+\//, `${m.id}: a fixed price's source is the page's address`);
      assert.match(m.price.source.date, /^\d{4}-\d{2}-\d{2}$/, `${m.id}: and the day it was read`);
      assert.equal(m.price.currency, 'USD', m.id);
      assert.ok(m.price.rule.length > 10 && m.price.source.quote.length > 10, `${m.id}: the rule and the quote`);
    } else {
      assert.ok(m.priceUnknown && m.priceUnknown.why.length > 20 && m.priceUnknown.source.quote.length > 10, `${m.id}: an unknown price says why`);
    }
    if (m.kind === 'video') {
      const l = m.limits!;
      assert.ok(l.defaultDuration! <= l.maxDuration!, m.id);
      if (l.durations) assert.ok(l.durations.includes(l.defaultDuration!), `${m.id}: the default length is one the model takes`);
    }
    if (m.kind === 'image' || m.kind === 'video') assert.ok((m.limits?.dimensions ?? []).length > 0, `${m.id}: its sizes`);
  }
});

test('the fixed prices are the ones the saved readings support, and only those', () => {
  assert.equal(MODELS.filter((m) => m.price).length, 19);
  // Unknown: reckoned from tokens, compute time or an estimate, or
  // sent through a route the page has no price for (Eleven v4: Text to Dialogue).
  assert.deepEqual(MODELS.filter((m) => !m.price).map((m) => m.id).sort(), [
    'eleven_v4', 'fal-ai/esrgan', 'gemini-3.1-flash-lite-image', 'gemini-nano-banana-2.1', 'gemini-omni-1.2-flash', 'google/gemini-2.5-flash',
    'google/gemini-2.5-flash-image', 'google/gemini-3.1-pro-preview', 'gpt-4o', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']);
  const hedra = MODELS.find((m) => m.id === 'hedra-character-3')!;
  assert.equal(costAt(apiPrice(hedra.price!), { seconds: 12 }), 0.6, 'at 720p, the resolution Flimmer asks for');
  assert.ok(!MODELS.some((m) => /wallet|Studio subscription|own ElevenLabs plan/.test(JSON.stringify(m))), 'no note the pages do not say');
});

test('a listed price is read in the shared shape, and anything else is unknown', () => {
  const at = '2026-11-17T03:00:00.000Z';
  assert.deepEqual(listedToPrice({ unitPrice: 0.04, unit: 'image', fetchedAt: at }, 'fal-api'),
    { amount: 0.04, currency: 'USD', per: 'image', source: 'fal-api', asOf: '2026-11-17' });
  assert.equal(listedToPrice({ unitPrice: 0.5, unit: 'video', fetchedAt: at }, 'fal-api')?.per, 'clip');
  assert.equal(listedToPrice({ unitPrice: 0.04, unit: 'image', currency: 'EUR', fetchedAt: at }, 'fal-api'), null, 'another currency');
  assert.equal(listedToPrice({ unitPrice: 0.04, unit: 'megapixel', fetchedAt: at }, 'fal-api'), null, 'a unit that is not a picture or a clip');
  assert.equal(listedToPrice({ unitPrice: 0.04, unit: 'image', fetchedAt: '' }, 'fal-api'), null, 'a price without the day it was read');
  assert.equal(listedToPrice({ unitPrice: Number.NaN, unit: 'image', fetchedAt: at }, 'fal-api'), null);
  assert.equal(listedToPrice(null, 'openrouter-api'), null);
  const perSecond = { amount: 0.1, currency: 'USD' as const, per: 'second', source: 'fal-api', asOf: '2026-11-17' };
  assert.equal(costAt(perSecond, { seconds: 8 }), 0.8);
  assert.equal(costAt(perSecond, {}), null, 'per second without a length');
  assert.equal(costAt(null, { images: 2 }), null);
  assert.deepEqual(priceFields(null), { price: null });
  assert.deepEqual(priceFields(perSecond, at), { price: perSecond, costPerSecond: 0.1, priceSource: 'fal-api', priceAsOf: '2026-11-17', priceFetchedAt: at });
  assert.equal(allowedDuration({ durations: [4, 6, 8] }, 5), 4, 'a tie goes to the shorter');
  assert.equal(allowedDuration({ durations: [5, 10] }, 8), 10);
  assert.equal(allowedDuration({}, 7), 7);
});

// MARK: - One list

test('the provider tables are the register\'s models, and nothing else', () => {
  const imageIds = aiManager.modelsWithKey(() => true).map((m) => `${m.provider} ${m.id}`).sort();
  assert.deepEqual(imageIds, MODELS.filter((m) => m.kind === 'image').map((m) => `${m.provider} ${m.id}`).sort());
  const videoIds = aiManager.videoModelsWithKey(() => true).map((m) => `${m.provider} ${m.id}`).sort();
  assert.deepEqual(videoIds, MODELS.filter((m) => m.kind === 'video').map((m) => `${m.provider} ${m.id}`).sort());
  assert.deepEqual([...LIPSYNC_MODELS].sort(), MODELS.filter((m) => m.kind === 'lipsync').map((m) => m.id).sort());
  // One name for fal: the video provider is "fal" like the image provider (it was "fal-video").
  assert.deepEqual(aiManager.videoProvidersWithKey(() => true).map((p) => p.name).sort(), ['fal', 'google']);
  assert.deepEqual(aiManager.providersWithKey(() => true).map((p) => p.name).sort(), ['custom', 'fal', 'google', 'openai', 'openrouter']);
});

test('no price is written anywhere in the server but in the register', () => {
  const offenders: string[] = [];
  for (const file of sources(SRC)) {
    const name = path.relative(SRC, file);
    if (THE_REGISTER.has(name)) continue;
    const text = code(fs.readFileSync(file, 'utf8'));
    for (const pattern of [
      /\bcostPer(Image|Generation|Second)\s*:\s*\d/,          // a model table's price
      /\b(unitPrice|amount)\s*:\s*\d+(\.\d+)?\b(?!\s*\*)/,    // a price object with a number in it
      /\bprice\w*\s*[:=]\s*\d*\.\d+/i,                         // a price as a decimal number
      /\bpriceSource\s*:\s*['"]table['"]/,                     // the old table's source
    ]) {
      const hit = pattern.exec(text);
      if (hit) offenders.push(`${name}: ${hit[0]}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the lip-sync, upscale, voice and text models are named in the register only', () => {
  const ids = MODELS.filter((m) => ['lipsync', 'upscale', 'voice', 'text'].includes(m.kind)).map((m) => m.id);
  const offenders: string[] = [];
  for (const file of sources(SRC)) {
    const name = path.relative(SRC, file);
    if (THE_REGISTER.has(name)) continue;
    const text = code(fs.readFileSync(file, 'utf8'));
    for (const id of ids) if (text.includes(`'${id}'`) || text.includes(`"${id}"`) || text.includes(`/${id}'`) || text.includes(`/${id}\``)) offenders.push(`${name}: ${id}`);
  }
  assert.deepEqual(offenders, []);
});

// MARK: - Removed, and the hidden list

test('Replicate and Sora are gone, and OpenAI\'s shut-down image models are not offered', () => {
  assert.ok(!(KEY_PROVIDERS as readonly string[]).includes('replicate'));
  assert.ok(!fs.existsSync(path.join(SRC, 'services/ai/replicate-provider.ts')));
  const video = fs.readFileSync(path.join(SRC, 'services/ai/video-providers.ts'), 'utf8');
  assert.doesNotMatch(code(video), /Sora|api\.openai\.com\/v1\/videos/);
  assert.equal(aiManager.findVideoModelProvider('sora-2'), undefined);
  assert.equal(aiManager.findVideoModelProvider('sora'), undefined);
  // A discovered fal video model is no longer routed to a provider that refuses it once the job has started.
  assert.equal(aiManager.findVideoModelProvider('fal-ai/some-discovered/video'), undefined);
  for (const id of ['gpt-image-1', 'dall-e-3', 'google/gemini-2.0-flash-exp', 'google/gemini-2.0-flash-exp:free', 'black-forest-labs/flux-1.1-pro', 'stability-ai/sdxl']) {
    assert.ok(!MODELS.some((m) => m.id === id), `${id} is not in the register`);
  }
});

test('the "hidden until tried" list does not come back', () => {
  for (const file of ['lib/hidden-until-tried.ts', 'lib/hidden-until-tried.json']) assert.ok(!fs.existsSync(path.join(SRC, file)), file);
  for (const file of sources(SRC)) {
    const text = code(fs.readFileSync(file, 'utf8'));
    const name = path.relative(SRC, file);
    assert.doesNotMatch(text, /FLIMMER_ENABLE_HIDDEN|hidden-until-tried|requireFeature\(|requireModel\(|offeredModels\(/, name);
  }
  const lipsync = fs.readFileSync(path.join(SRC, 'routes/generation/lipsync.ts'), 'utf8');
  assert.match(lipsync, /requireLipsyncModel\(params\.model\)/, 'lip sync still runs only the register\'s models');
});

// MARK: - The lengths sent

test('a fal video is asked for at a length the model takes, and Veo 3 never at 5 s or square', async () => {
  const sent: any[] = [];
  const undo = replaceProviderTransportForTests(async (url, init) => {
    const u = new URL(url);
    if (init?.method === 'POST') {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ status_url: `https://queue.fal.run${u.pathname}/requests/r1/status`, response_url: `https://queue.fal.run${u.pathname}/requests/r1` }), { status: 200 });
    }
    if (u.pathname.endsWith('/status')) return new Response(JSON.stringify({ status: 'COMPLETED' }), { status: 200 });
    return new Response(JSON.stringify({ video: { url: 'https://v3.fal.media/files/x/clip.mp4' } }), { status: 200 });
  });
  const undoWait = replacePollWaitForTests(() => Promise.resolve());
  try {
    const fal = new FalVideoProvider();
    const run = (model: string, duration: number | undefined, width = 1280, height = 720) =>
      fal.generateVideo({ prompt: 'a test', model, duration, width, height }, { apiKey: 'not-a-key-fal' });
    const veo = 'fal-ai/veo3/image-to-video';
    const kling = 'fal-ai/kling-video/v2.5-turbo/pro/image-to-video';
    assert.equal((await run(veo, undefined)).duration, 8);
    assert.equal((await run(veo, 5)).duration, 4);
    await run(veo, 7, 1024, 1024);
    assert.equal((await run(kling, 7)).duration, 5);
    assert.equal((await run(kling, 30)).duration, 10);
    assert.deepEqual(sent.map((b) => b.duration), ['8s', '4s', '6s', '5', '10']);
    assert.equal(sent[2].aspect_ratio, 'auto', 'a square request is "auto": Veo 3 has no 1:1');
    // Wan 2.5 is asked for at the request's resolution (before, fal's default 1080p).
    const wan = 'fal-ai/wan-25-preview/text-to-video';
    sent.length = 0;
    await run(wan, 10);
    await run(wan, 5, 720, 1280);
    await run(wan, 5, 1024, 1024);
    assert.deepEqual(sent.map((b) => [b.resolution, b.aspect_ratio, b.duration]), [['720p', '16:9', '10'], ['720p', '9:16', '5'], ['1080p', '1:1', '5']]);
    // And priced at what was sent.
    assert.equal(fal.estimateVideoCost({ prompt: 'x', model: wan, duration: 10, width: 1280, height: 720 }), 1);
    // Veo 3's sound: generateAudio is optional; absent, on (fal's default); false, off.
    sent.length = 0;
    await run(veo, 8);
    await fal.generateVideo({ prompt: 'a test', model: veo, duration: 8, width: 1280, height: 720, generateAudio: false }, { apiKey: 'not-a-key-fal' });
    await fal.generateVideo({ prompt: 'a test', model: veo, duration: 8, width: 1280, height: 720, generateAudio: true }, { apiKey: 'not-a-key-fal' });
    assert.deepEqual(sent.map((b) => b.generate_audio), [true, false, true]);
    // Only Veo 3 is sent the field; the others have no sound to turn off.
    sent.length = 0;
    await fal.generateVideo({ prompt: 'a test', model: kling, duration: 5, width: 1280, height: 720, generateAudio: false }, { apiKey: 'not-a-key-fal' });
    assert.equal(sent[0].generate_audio, undefined);
    // The list says which model has the choice.
    assert.deepEqual(fal.getVideoModels().filter((m) => m.audioChoice).map((m) => m.id), [veo]);
  } finally {
    undo(); undoWait();
  }
  network.assertUntouched();
});

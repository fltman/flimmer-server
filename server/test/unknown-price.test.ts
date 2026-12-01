/**
 * A cost is what somebody states for the model, or it is unknown (null), all the way: the
 * estimate a route answers with, what is written in `generation_log.cost`, and what the
 * Copilot's dailies report. The stand-in values the estimates used to fall back on (0.04,
 * 0.025 and 0.10 for a model without a price, 0 for an unknown model or an unknown fal price)
 * are gone: they went out as `estimatedCost`, into the log, and from there into the report as
 * if they were costs.
 *
 * No database, no network, no provider.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

Object.assign(process.env, {
  NODE_ENV: 'test', FLIMMER_NO_DOTENV: '1',
  OPENROUTER_API_KEY: '', OPENAI_API_KEY: '', FAL_KEY: '', FAL_API_KEY: '', REPLICATE_API_TOKEN: '',
  // One extra model with a price, one without, one free.
  OPENROUTER_EXTRA_MODELS: 'test/with-price:Med pris:0.03,test/no-price:Utan pris,test/free:Gratis:0',
});

const { aiManager } = await import('../src/services/ai/index.js');
const { FalProvider } = await import('../src/services/ai/fal-provider.js');
const { OpenAIProvider } = await import('../src/services/ai/openai-provider.js');
const { OpenRouterProvider } = await import('../src/services/ai/openrouter-provider.js');
const { CustomProvider } = await import('../src/services/ai/custom-provider.js');
const { FalVideoProvider } = await import('../src/services/ai/video-providers.js');
const { falCost, rememberFalPriceForTest, forgetFalPricesForTest } = await import('../src/services/ai/fal-pricing.js');
const { listedPrice, sumKnownCosts } = await import('../src/lib/known-price.js');
const { MODELS, effectivePrice, costAt } = await import('../src/lib/model-registry.js');
const { lookupListedPrice } = await import('../src/services/ai/listed-prices.js');
const { dailiesGenerationLines, costPhrase } = await import('../src/lib/dailies-cost.js');

const image = (model: string, numImages = 1) => ({ model, numImages, prompt: 'x', width: 1024, height: 1024 });
const video = (model: string, duration?: number) => ({ model, duration, prompt: 'x', width: 1280, height: 720 });
const UNKNOWN = 'nobody/has-heard-of-this-model';
const FETCHED = '2026-11-17T03:00:00.000Z';

test('no fixed price without a source: a register model has its page\'s price (address, day, words) or none, and without a list\'s word an unknown one stays unknown', () => {
  forgetFalPricesForTest();
  for (const provider of [new FalProvider(), new OpenAIProvider(), new OpenRouterProvider()]) {
    assert.equal(provider.estimateCost(image(UNKNOWN, 3)), null, `${provider.name}: a model that is not in its table`);
    for (const model of provider.getModels().filter((m) => !m.id.startsWith('test/'))) {
      const entry = MODELS.find((m) => m.id === model.id)!;
      if (entry.price) {
        // The register's own price, with the page as its source and the day it was read.
        assert.equal(model.price?.source, entry.price.source.url, model.id);
        assert.equal(model.price?.asOf, entry.price.source.date, model.id);
        continue;
      }
      assert.equal(provider.estimateCost(image(model.id, 3)), null, `${provider.name}: ${model.id}`);
      assert.equal(model.price, null, `${model.id}: the list says null`);
      assert.equal(model.costPerImage, undefined, `${model.id}: no older price field beside an unknown price`);
      assert.equal(model.priceSource, undefined, `${model.id}: an unknown price has no source`);
    }
  }
  // OpenAI's and OpenRouter's pictures are priced by tokens: unknown.
  for (const id of ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']) assert.equal(new OpenAIProvider().estimateCost(image(id, 1)), null, id);
  assert.equal(new OpenRouterProvider().estimateCost(image('google/gemini-2.5-flash-image', 1)), null);
  for (const model of new FalVideoProvider().getVideoModels()) {
    assert.ok(new FalVideoProvider().estimateVideoCost(video(model.id, 5)) !== null, `${model.id}: fal's page states its price`);
    assert.equal(model.price?.asOf, '2026-11-19', model.id);
  }
  for (const m of MODELS.filter((x) => x.price !== null)) {
    assert.ok(m.price && Number.isFinite(m.price.amount) && m.price.amount >= 0, `${m.id}: an amount`);
    assert.equal(m.price!.currency, 'USD', `${m.id}: in dollars`);
    assert.match(m.price!.source.url, /^https:\/\/\S+$/, `${m.id}: a fixed price says where it was read`);
    assert.match(m.price!.source.date, /^\d{4}-\d{2}-\d{2}$/, `${m.id}: and on which day`);
  }
  // An extra model from the environment: the operator's own entry, with a price, without one, and free.
  const openrouter = new OpenRouterProvider();
  assert.equal(openrouter.estimateCost(image('test/with-price', 2)), 0.06);
  assert.equal(openrouter.estimateCost(image('test/no-price', 2)), null);
  assert.equal(openrouter.estimateCost(image('test/free', 2)), 0);
  assert.deepEqual(openrouter.getModels().find((m) => m.id === 'test/with-price')?.price,
    { amount: 0.03, currency: 'USD', per: 'image', source: 'environment', asOf: null });
  // A self-hosted endpoint: nobody states a price.
  assert.equal(new CustomProvider().estimateCost(), null);
});

test('a price fal\'s own list states is known for a model the register has none for, with fal-api as its source and the day it was read; the register\'s comes first', () => {
  forgetFalPricesForTest();
  try {
    rememberFalPriceForTest({ endpointId: 'fal-ai/flux/dev', unitPrice: 0.03, unit: 'image', currency: 'USD', fetchedAt: FETCHED });
    rememberFalPriceForTest({ endpointId: 'fal-ai/new/per-second', unitPrice: 0.07, unit: 'second', currency: 'USD', fetchedAt: FETCHED });
    rememberFalPriceForTest({ endpointId: 'fal-ai/new/per-video', unitPrice: 0.2, unit: 'video', currency: 'USD', fetchedAt: FETCHED });
    rememberFalPriceForTest({ endpointId: 'fal-ai/new/per-megapixel', unitPrice: 0.02, unit: 'megapixel', currency: 'USD', fetchedAt: FETCHED });
    rememberFalPriceForTest({ endpointId: 'fal-ai/new/in-euro', unitPrice: 0.04, unit: 'image', currency: 'EUR', fetchedAt: FETCHED });
    const dev = new FalProvider().getModels().find((m) => m.id === 'fal-ai/flux/dev')!;
    assert.equal(dev.price?.source, 'https://fal.ai/models/fal-ai/flux/dev', 'the register\'s price (fal\'s page) before the list');
    assert.equal(dev.price?.per, 'megapixel');
    assert.equal(dev.costPerImage, undefined, 'a price per megapixel is no price per image');
    const listed = (id: string) => effectivePrice({ id, provider: 'fal', price: null }, lookupListedPrice);
    assert.deepEqual(listed('fal-ai/new/per-second'), { amount: 0.07, currency: 'USD', per: 'second', source: 'fal-api', asOf: '2026-11-17' });
    assert.equal(costAt(listed('fal-ai/new/per-second'), { seconds: 10 }), 0.7);
    assert.equal(listed('fal-ai/new/per-video')?.per, 'clip');
    assert.equal(costAt(listed('fal-ai/new/per-video'), { seconds: 3 }), 0.2, 'a price per clip, whatever its length');
    assert.equal(listed('fal-ai/new/per-megapixel'), null, 'a list\'s price per megapixel is not read as one per picture');
    assert.equal(listed('fal-ai/new/in-euro'), null, 'a price in another currency is never read as dollars');
    assert.equal(listed('fal-ai/esrgan'), null, 'the list has nothing for it');
  } finally {
    forgetFalPricesForTest();
  }
});

test('the manager answers null, not 0, for a model nobody has a price for', () => {
  assert.equal(aiManager.estimateCost(image(UNKNOWN, 2)), null);
  assert.equal(aiManager.estimateVideoCost(video(UNKNOWN, 5)), null);
  assert.equal(aiManager.estimateCost(image('gpt-image-2.6-flare', 2)), null);
  assert.equal(aiManager.estimateCost(image('fal-ai/flux/dev', 2)), 0.1, 'fal\'s page: two started megapixels each at $0.025');
});

test('fal\'s price: per image, per video, per second times the length; unknown where the unit or the amount is not known', () => {
  assert.equal(falCost(null, { imageCount: 2 }), null);
  assert.equal(falCost(undefined, {}), null);
  assert.equal(falCost({ unitPrice: 0, unit: 'video' }, {}), null, 'a price of 0 in the list is no price');
  assert.equal(falCost({ unitPrice: 0.03, unit: 'image' }, { imageCount: 2 }), 0.06);
  assert.equal(falCost({ unitPrice: 0.03, unit: 'image' }, {}), null, 'per image without the number of images');
  assert.equal(falCost({ unitPrice: 0.5, unit: 'video' }, {}), 0.5);
  assert.equal(falCost({ unitPrice: 0.1, unit: 'second' }, { outputDurationSec: 8 }), 0.8);
  assert.equal(falCost({ unitPrice: 0.1, unit: 'second' }, {}), null, 'per second without a length (it was 5 seconds)');
  assert.equal(falCost({ unitPrice: 0.1, unit: 'second' }, { outputDurationSec: 0 }), null);
  assert.equal(falCost({ unitPrice: 0.02, unit: 'megapixel' }, { imageCount: 1 }), null, 'a unit this does not know (it was taken as a price per generation)');
});

test('a sum holds the known costs only and says how many had none', () => {
  assert.equal(listedPrice(undefined, 3), null);
  assert.equal(listedPrice(null), null);
  assert.equal(listedPrice(Number.NaN), null);
  assert.equal(listedPrice(-1), null);
  assert.equal(listedPrice(0, 3), 0);
  assert.equal(listedPrice(0.05, 2), 0.1);
  assert.deepEqual(sumKnownCosts([]), { total: 0, unpriced: 0 });
  assert.deepEqual(sumKnownCosts([0.5, null, 0.25, undefined, 0]), { total: 0.75, unpriced: 2 });
  assert.equal(costPhrase([0.5, 0.25]), '$0.75');
  assert.equal(costPhrase([0.5, null, null]), '$0.50 (+ 2 generations without a known price, not in the sum)');
  assert.equal(costPhrase([null]), 'no known price (1 generation)');
});

test('the dailies: a cost that is Flimmer\'s upper bound makes the total and its lines "at most"', () => {
  const lines = dailiesGenerationLines([
    { userName: 'Bo', model: 'fal-ai/flux/dev', status: 'completed', cost: 0.05, costBound: 'atMost' },
    { userName: 'Anna', model: 'fal-ai/nano-banana', status: 'completed', cost: 0.0398 },
  ]);
  assert.match(lines[0], /Total known cost: at most \$0\.09\./);
  assert.match(lines[1], /^1 generation logged at Flimmer's upper bound .*AT MOST/);
  assert.ok(lines.includes('  - Bo: 1 generation(s), at most $0.05'));
  assert.ok(lines.includes('  - Anna: 1 generation(s), $0.04'));
});

test('the dailies: generations without a known price are counted beside the total, never as $0', () => {
  const gen = (userName: string, model: string, cost: number | null, status = 'completed') => ({ userName, model, cost, status });
  const lines = dailiesGenerationLines([
    gen('Anna', 'fal-ai/flux/dev', 0.05), gen('Anna', 'fal-ai/flux/dev', 0.05), gen('Anna', 'new/model', null),
    gen('Bo', 'new/model', null), gen('Bo', 'fal-ai/flux/dev', null, 'failed'), gen('Bo', 'sora-2', 0.4), gen('Bo', 'sora-2', null, 'pending'),
  ]);
  assert.deepEqual(lines, [
    'GENERATIONS: 7 total (5 completed, 1 failed). Total known cost: $0.50.',
    '2 generations without a known price: NOT in the total (their cost is unknown, not $0). Say this number whenever you say the total.',
    'Cost by team member:',
    '  - Bo: 4 generation(s), $0.40 (+ 1 generation without a known price, not in the sum)',
    '  - Anna: 3 generation(s), $0.10 (+ 1 generation without a known price, not in the sum)',
    'By model:',
    '  - fal-ai/flux/dev: 3 generation(s), $0.10',
    '  - new/model: 2 generation(s), no known price (2 generations)',
    '  - sora-2: 2 generation(s), $0.40',
  ]);
  // Everything priced: no second line, and the total is the whole cost.
  assert.deepEqual(dailiesGenerationLines([gen('Anna', 'm', 0.25), gen('Anna', 'm', 0)]), [
    'GENERATIONS: 2 total (2 completed, 0 failed). Total known cost: $0.25.',
    'Cost by team member:', '  - Anna: 2 generation(s), $0.25', 'By model:', '  - m: 2 generation(s), $0.25',
  ]);
  // Only failures: nothing has a cost yet, and nothing is called unpriced.
  assert.deepEqual(dailiesGenerationLines([gen('Anna', 'm', null, 'failed')]), [
    'GENERATIONS: 1 total (0 completed, 1 failed). Total known cost: $0.00.',
    'Cost by team member:', '  - Anna: 1 generation(s), no cost yet', 'By model:', '  - m: 1 generation(s), no cost yet',
  ]);
  assert.deepEqual(dailiesGenerationLines([]), ['GENERATIONS: 0 total (0 completed, 0 failed). Total known cost: $0.00.']);
});

// The source: no estimate falls back on a number, and a logged or reported cost is never "?? 0".
test('no stand-in price is left in the estimates, the log or the reports', () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
  const read = (file: string) => fs.readFileSync(path.join(src, file), 'utf8');
  const estimators = ['services/ai/fal-provider.ts', 'services/ai/openai-provider.ts', 'services/ai/openrouter-provider.ts',
    'services/ai/custom-provider.ts', 'services/ai/video-providers.ts', 'services/ai/index.ts', 'services/ai/fal-pricing.ts',
    'services/ai/registry-models.ts', 'lib/model-registry.ts'];
  for (const file of estimators) {
    const text = read(file);
    // `costPerImage || 0.04`, `costPerGeneration || 0.10`, `estimateCost(params) || 0`, `duration || 5`.
    assert.doesNotMatch(text, /costPer\w+\s*(\|\||\?\?)\s*[\d.]+/, `${file}: a listed price falls back on a number`);
    assert.doesNotMatch(text, /estimate\w*Cost\([^)]*\)\s*(\|\||\?\?)\s*[\d.]+/, `${file}: an estimate falls back on a number`);
    assert.doesNotMatch(text, /(outputDurationSec|imageCount)\s*\|\|\s*\d/, `${file}: an amount falls back on a number`);
    assert.doesNotMatch(text, /parseFloat\(costStr\)\s*\|\|/, `${file}: an entry without a price gets one`);
  }
  assert.match(read('services/ai/index.ts'), /estimateCost\(params: GenerateImageParams\): number \| null/);
  assert.match(read('services/ai/types.ts'), /estimateVideoCost\(params: GenerateVideoParams\): number \| null/);
  // The routes pass the estimate on as it is (null included), and the log takes null.
  assert.match(read('routes/generation/image.ts'), /const estimatedCost = provider\.estimateCost\(params\);[^]*\n {6}estimatedCost,\n/);
  assert.match(read('routes/generation/video.ts'), /estimatedCost: provider\.estimateVideoCost\(params\),/);
  assert.match(read('db/schema.ts'), /\n {2}cost: real\('cost'\),\n/, 'generation_log.cost must stay nullable');
  // The dailies sum nothing by themselves.
  const copilot = read('routes/copilot.ts');
  assert.match(copilot, /lines\.push\(\.\.\.dailiesGenerationLines\(gens\)\);/);
  assert.doesNotMatch(copilot, /cost \?\? 0/);
  assert.match(copilot, /never count them as \$0/);
});

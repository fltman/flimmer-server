import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, rm } from 'fs/promises';
import { join } from 'path';
import sharp from 'sharp';
import {
  canTransition, pollJob, publicJob, recoveryAction, JOB_TIMEOUT_MESSAGE, RESUME_MAX_AGE_MS,
  type JobPatch, type JobProvider, type JobRecord, type ProviderState,
} from '../src/lib/job-state.js';
import { downloadImageTo } from '../src/lib/save-image.js';
import { listDir, removeDir, tempDir } from './helpers/tmp.js';

const job = (over: Partial<JobRecord> = {}): JobRecord => ({
  id: 'upscale-1', kind: 'upscale', workspaceId: 'w', projectId: 'p', userId: 'u',
  status: 'processing', progress: null, provider: 'fal', providerRequestId: 'req-1',
  resultUrl: null, error: null, metadata: { imageUrl: '/uploads/a.png', scale: 2 },
  createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'), completedAt: null,
  ...over,
});

/** A provider that answers from a script, and a store that records every save. */
function harness(states: (ProviderState | Error)[], complete?: JobProvider['complete']) {
  const saves: JobPatch[] = [];
  const asked: string[] = [];
  let finished = false;
  const provider: JobProvider = {
    async status(requestId) {
      asked.push(requestId);
      const next = states.shift() ?? { state: 'running' as const };
      if (next instanceof Error) throw next;
      return next;
    },
    complete: complete ?? (async () => ({ resultUrl: '/uploads/generated/upscale-x.png', metadata: { width: 200, height: 100 } })),
  };
  const opts = {
    async save(_id: string, patch: JobPatch) {
      if (finished) return false;
      saves.push(patch);
      if (patch.status === 'completed' || patch.status === 'failed') finished = true;
      return true;
    },
    sleep: async () => undefined,
    maxAttempts: 5,
  };
  return { provider, opts, saves, asked };
}

test('transitions: finished jobs never change, nothing returns to pending', () => {
  assert.equal(canTransition('pending', 'processing'), true);
  assert.equal(canTransition('processing', 'completed'), true);
  assert.equal(canTransition('processing', 'failed'), true);
  assert.equal(canTransition('processing', 'pending'), false);
  assert.equal(canTransition('completed', 'failed'), false);
  assert.equal(canTransition('failed', 'processing'), false);
});

test('pollJob: queued -> running -> completed stores the result and keeps metadata', async () => {
  const h = harness([{ state: 'queued' }, { state: 'running', progress: 40 }, { state: 'completed' }]);
  const done = await pollJob(job({ status: 'pending' }), h.provider, h.opts);
  assert.equal(done.status, 'completed');
  assert.equal(done.resultUrl, '/uploads/generated/upscale-x.png');
  assert.deepEqual(done.metadata, { imageUrl: '/uploads/a.png', scale: 2, width: 200, height: 100 });
  assert.ok(done.completedAt);
  assert.deepEqual(h.asked, ['req-1', 'req-1', 'req-1']);
  // pending -> processing is persisted once, then the final state.
  assert.deepEqual(h.saves.map((s) => s.status), ['processing', 'completed']);
});

test('pollJob: transient provider errors are retried, a provider failure ends the job', async () => {
  const h = harness([new Error('ECONNRESET'), { state: 'unknown' }, { state: 'failed', error: 'bad image' }]);
  const done = await pollJob(job(), h.provider, h.opts);
  assert.equal(done.status, 'failed');
  assert.equal(done.error, 'bad image');
  assert.equal(h.asked.length, 3);
});

test('pollJob: times out, and a failing result download fails the job', async () => {
  const slow = harness([]);
  const timedOut = await pollJob(job(), slow.provider, slow.opts);
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.error, JOB_TIMEOUT_MESSAGE);
  assert.equal(slow.asked.length, 5);

  const broken = harness([{ state: 'completed' }], async () => { throw new Error('Failed to fetch upscale result'); });
  const failed = await pollJob(job(), broken.provider, broken.opts);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'Failed to fetch upscale result');
});

test('pollJob: no provider request id, or an already finished job, never calls the provider', async () => {
  const a = harness([{ state: 'completed' }]);
  const never = await pollJob(job({ providerRequestId: null }), a.provider, a.opts);
  assert.equal(never.status, 'failed');
  assert.equal(a.asked.length, 0);

  const b = harness([{ state: 'failed' }]);
  const kept = await pollJob(job({ status: 'completed', resultUrl: '/x.png' }), b.provider, b.opts);
  assert.equal(kept.status, 'completed');
  assert.equal(b.asked.length, 0);
  assert.equal(b.saves.length, 0);
});

test('pollJob: a job finished elsewhere is not overwritten', async () => {
  const h = harness([{ state: 'completed' }]);
  h.opts.save = async () => false; // the row is already completed/failed
  const done = await pollJob(job(), h.provider, h.opts);
  assert.equal(done.status, 'processing');
  assert.equal(done.resultUrl, null);
});

test('recoveryAction: resume fal upscales with a request id, fail the rest with a reason', () => {
  const now = new Date('2026-01-01T00:05:00Z');
  assert.deepEqual(recoveryAction(job(), now), { action: 'resume' });
  assert.deepEqual(recoveryAction(job({ status: 'completed' }), now), { action: 'none' });
  assert.deepEqual(recoveryAction(job({ status: 'failed' }), now), { action: 'none' });

  const noRequest = recoveryAction(job({ providerRequestId: null }), now);
  assert.equal(noRequest.action, 'fail');
  assert.match((noRequest as { error: string }).error, /before the job reached the provider/);

  const world = recoveryAction(job({ kind: 'world3d', provider: 'local', providerRequestId: null }), now);
  assert.equal(world.action, 'fail');
  assert.match((world as { error: string }).error, /3D scene/);

  const old = recoveryAction(job(), new Date(job().createdAt.getTime() + RESUME_MAX_AGE_MS + 1));
  assert.equal(old.action, 'fail');
  assert.match((old as { error: string }).error, /too old to resume/);
});

test('publicJob: no credentials or provider request id leave the server', () => {
  const out = publicJob(job({ status: 'completed', resultUrl: '/uploads/generated/u.png', completedAt: new Date('2026-01-01T00:01:00Z') }));
  assert.deepEqual(Object.keys(out).sort(), [
    'completedAt', 'createdAt', 'error', 'id', 'kind', 'metadata', 'progress', 'projectId',
    'resultUrl', 'status', 'updatedAt', 'userId', 'workspaceId',
  ]);
  assert.equal(out.completedAt, '2026-01-01T00:01:00.000Z');
  assert.doesNotMatch(JSON.stringify(out), /req-1|apiKey|falKey/i);
});

test('downloadImageTo: stores a provider image locally, refuses non-images and failures', async () => {
  const dir = tempDir('upscale-result');
  try {
    const png = await sharp({ create: { width: 80, height: 40, channels: 3, background: '#00f' } }).png().toBuffer();
    const calls: string[] = [];
    const fake = (body: Buffer | string, status = 200): typeof fetch => (async (url: any) => {
      calls.push(String(url));
      return new Response(body, { status });
    }) as typeof fetch;

    const saved = await downloadImageTo('https://fal.media/files/x/out.png', dir, 'upscale', 'id1', fake(png));
    assert.ok(saved);
    assert.equal(saved.fileName, 'upscale-id1.png');
    assert.equal(saved.width, 80);
    assert.equal(saved.height, 40);
    assert.equal(saved.fileSize, png.length);
    assert.deepEqual(calls, ['https://fal.media/files/x/out.png']);

    assert.equal(await downloadImageTo('https://fal.media/x', dir, 'upscale', 'id2', fake('<html>expired</html>')), null);
    assert.equal(await downloadImageTo('https://fal.media/x', dir, 'upscale', 'id3', fake(png, 404)), null);
    assert.equal(await downloadImageTo('https://fal.media/x', dir, 'upscale', 'id4', fake(png), 10), null);
    assert.equal(await downloadImageTo('file:///etc/passwd', dir, 'upscale', 'id5', fake(png)), null);
    assert.deepEqual(listDir(dir), ['upscale-id1.png']);
  } finally {
    removeDir(dir);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { webLaunch } from '../src/web/launch.ts';
import { createLifeSession } from '../src/app/session.ts';
import { WorldController } from '../src/web/controller.ts';

test('种子启动保留原存档和经验库，画质选项不改变存档身份', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'deer-resume-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'data/local-rsi-play-seed-2026');
  const env = {
    DEER_LIVE_DB: join(path, 'deer.sqlite'),
    DEER_LIVE_EXPERIENCE_PATH: join(path, 'experience.json'),
    DEER_LIVE_MODEL: 'qwen3-8b-local-rsi',
  };
  const launch = webLaunch(['--seed=2026'], env, cwd);
  const resumed = webLaunch(['--seed=2026', '--quality=light'], env, cwd);
  assert.equal(resumed.sessionId, launch.sessionId);
  for (const override of [{DEER_LIVE_DB: 'another.sqlite'}, {DEER_LIVE_EXPERIENCE_PATH: 'other.json'}, {DEER_LIVE_MODEL: 'another'}]) {
    assert.notEqual(webLaunch(['--seed=2026'], {...env,...override}, cwd).sessionId, launch.sessionId);
  }
  assert.notEqual(webLaunch(['--seed=2027'], env, cwd).sessionId, launch.sessionId);
  assert.equal(webLaunch(['--seed=2026'], {}, cwd).settings.storage.path, 'data/procedural-seed-2026/deer.sqlite');
  const open = (config: typeof launch) => {
    const s = createLifeSession(config.settings);
    const controller = new WorldController(s.store, config.settings, {
      model: 'test', decide: async () => ({choice: 'rest', action: {type: 'rest'}, reason: 'fixture', model: 'test', latencyMs: 0}),
    }, s.experience, s.thinking, s.calibration, s.motivation, config.scene);
    return {controller, close: async () => { await controller.close(); s.close(); }};
  };
  const a = open(launch);
  await a.controller.step();
  const before = a.controller.snapshot();
  await a.close();
  assert.equal(before.experience?.facts, 1);
  assert.equal(before.world.predators?.length, 1);
  const b = open(resumed);
  try {
    assert.deepEqual(b.controller.snapshot(), before);
    await b.controller.step();
    assert.equal(b.controller.snapshot().world.tick, 2);
    assert.equal(b.controller.snapshot().experience?.facts, 2);
  } finally { await b.close(); }
});

test('本机预检在独立目录中验证配置，不能重写或清空已有存档', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'deer-preflight-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  for (const dir of ['scripts', 'train', 'data/finetune/qwen3-8b-4bit', 'data/finetune/local-rsi/best-adapter', 'data/local-rsi-play-seed-2026']) {
    mkdirSync(join(cwd, dir), {recursive:true});
  }
  cpSync('src', join(cwd, 'src'), {recursive:true});
  cpSync('scripts/play-local-rsi.mjs', join(cwd, 'scripts/play-local-rsi.mjs'));
  writeFileSync(join(cwd, 'train/mlx-live-worker.py'), '');
  const config = join(cwd, 'data/local-rsi-play-seed-2026/runtime-config.json');
  writeFileSync(config, 'previous');
  const out = execFileSync(process.execPath, ['scripts/play-local-rsi.mjs','--seed=2026','--check','--fresh-save'], {cwd, encoding:'utf8', env:{}});
  assert.match(out, /local-rsi-play-seed-2026\/deer.sqlite/);
  assert.match(out, /轻盈流畅 · 目标上限 30 FPS/);
  const fine = execFileSync(process.execPath, ['scripts/play-local-rsi.mjs','--seed=2026','--check','--quality=fine','--fps=60'], {cwd, encoding:'utf8', env:{}});
  assert.match(fine, /绘本精致 · 目标上限 60 FPS/);
  assert.equal(readFileSync(config,'utf8'), 'previous');
});

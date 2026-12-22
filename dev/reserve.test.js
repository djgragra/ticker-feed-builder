// Backup feed (per feed) and age limit with reserve text (per profile)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/engine.js';
import { sanitizeProfile, sanitizeAgeLimit, newProfile } from '../src/settings.js';

const RSS = (items) => `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${items}</channel></rss>`;
const item = (t, d) => `<item><title>${t}</title><description>${d}</description></item>`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const H = 3_600_000;

async function setup({ ageLimit, fallbackUrl = '', staleHours = 0 } = {}) {
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'tfb-r-'));
  const table = {};
  let clock = 1_800_000_000_000;
  const get = async (url) => {
    if (table[url] instanceof Error) throw table[url];
    if (table[url]) return { status: 200, body: Buffer.from(table[url]), url, headers: {} };
    throw new Error('HTTP 404');
  };
  const engine = createEngine({ log: () => {}, get, builtinPlaceholder: async () => PNG, now: () => clock, retryDelayMs: 1, retries: 1 });
  const p = sanitizeProfile({
    ...newProfile('P'), outputDir: out, ageLimit,
    feeds: [{ id: 'f1', folder: 'News', url: 'https://main.test/a.xml', fallbackUrl, staleHours, maxItems: 3 }]
  });
  // the engine keeps a downloaded feed for 20 s: every run starts a little later
  const run = (opts = { all: true }) => { clock += 30_000; return engine.runProfile(p, () => {}, opts).then((r) => r.f1); };
  const title = () => fs.readFile(path.join(out, 'News_Title.Txt'), 'utf8');
  return { engine, p, out, table, run, title, advance: (ms) => { clock += ms; } };
}

test('settings: age limit is off by default and sanitized; fallbackUrl only http(s)', () => {
  assert.deepEqual(newProfile('x').ageLimit, { enabled: false, hours: 12, mode: 'text', text: 'News temporarily unavailable' });
  assert.deepEqual(sanitizeAgeLimit({ enabled: 1, hours: 9999, mode: 'weird', text: '  a\nb  ' }), { enabled: true, hours: 720, mode: 'text', text: 'a b' });
  assert.equal(sanitizeAgeLimit({ text: '   ' }).text, 'News temporarily unavailable');
  const p = sanitizeProfile({ feeds: [{ url: 'https://a.test/x', fallbackUrl: 'javascript:alert(1)' }, { url: 'https://a.test/y', fallbackUrl: 'https://b.test/y' }, { type: 'merge', fallbackUrl: 'https://c.test/' }] });
  assert.equal(p.feeds[0].fallbackUrl, '');
  assert.equal(p.feeds[1].fallbackUrl, 'https://b.test/y');
  assert.equal(p.feeds[2].fallbackUrl, '');
});

test('backup feed: used when the main feed fails, main feed takes the place back when it works again', async () => {
  const t = await setup({ fallbackUrl: 'https://backup.test/b.xml' });
  t.table['https://main.test/a.xml'] = RSS(item('Main1', 'm'));
  t.table['https://backup.test/b.xml'] = RSS(item('Backup1', 'b'));
  let r = await t.run();
  assert.equal(r.ok, true);
  assert.equal(r.source, 'primary');
  assert.equal(await t.title(), 'Main1');
  t.table['https://main.test/a.xml'] = new Error('timeout');
  r = await t.run();
  assert.equal(r.ok, true);
  assert.equal(r.source, 'backup');
  assert.equal(await t.title(), 'Backup1');
  t.table['https://main.test/a.xml'] = RSS(item('Main2', 'm'));
  r = await t.run();
  assert.equal(r.source, 'primary');
  assert.equal(await t.title(), 'Main2');
});

test('backup feed: both fail -> the run fails, files stay as they were; no backup configured -> unchanged behaviour', async () => {
  const t = await setup({ fallbackUrl: 'https://backup.test/b.xml' });
  t.table['https://main.test/a.xml'] = RSS(item('Main1', 'm'));
  await t.run();
  t.table['https://main.test/a.xml'] = new Error('down');
  const r = await t.run();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'fetch');
  assert.match(r.error, /backup feed/);
  assert.equal(await t.title(), 'Main1');
});

test('backup feed: a frozen main feed (same stories for staleHours) is replaced; moving again -> main back', async () => {
  const t = await setup({ fallbackUrl: 'https://backup.test/b.xml', staleHours: 2 });
  t.table['https://main.test/a.xml'] = RSS(item('Same', 'm'));
  t.table['https://backup.test/b.xml'] = RSS(item('Backup1', 'b'));
  assert.equal((await t.run()).source, 'primary');
  t.advance(1 * H);
  assert.equal((await t.run()).source, 'primary'); // not frozen long enough yet
  t.advance(2 * H);
  const r = await t.run();
  assert.equal(r.source, 'backup');
  assert.equal(await t.title(), 'Backup1');
  t.table['https://main.test/a.xml'] = RSS(item('Fresh', 'm'));
  assert.equal((await t.run()).source, 'primary');
  assert.equal(await t.title(), 'Fresh');
  // frozen but the backup does not work: the (frozen) main feed stays
  t.advance(3 * H);
  delete t.table['https://backup.test/b.xml'];
  const r2 = await t.run();
  assert.equal(r2.ok, true);
  assert.equal(r2.source, 'primary');
});

test('age limit: off by default -> old files stay forever', async () => {
  const t = await setup();
  t.table['https://main.test/a.xml'] = RSS(item('Old', 'o'));
  await t.run();
  t.table['https://main.test/a.xml'] = new Error('down');
  t.advance(100 * H);
  const r = await t.run();
  assert.equal(r.ok, false);
  assert.equal(r.reserve, undefined);
  assert.equal(await t.title(), 'Old');
});

test('age limit: reserve text after N hours without a good download, normal stories back at once afterwards', async () => {
  const t = await setup({ ageLimit: { enabled: true, hours: 6, mode: 'text', text: 'Back soon' } });
  t.table['https://main.test/a.xml'] = RSS(item('Old1', 'o') + item('Old2', 'o'));
  await t.run();
  t.table['https://main.test/a.xml'] = new Error('down');
  t.advance(5 * H);
  let r = await t.run();
  assert.equal(r.ok, false);
  assert.equal(r.reserve, undefined);
  assert.equal(await t.title(), 'Old1\nOld2');
  t.advance(2 * H);
  r = await t.run();
  assert.equal(r.ok, false); // still a failure for the alerts
  assert.equal(r.reserve, 'text');
  assert.equal(await t.title(), 'Back soon');
  assert.deepEqual((await fs.readdir(path.join(t.out, 'News'))).sort(), ['00001.JPG']);
  // the feed comes back with the SAME stories as before the failure: the files must still be rebuilt
  t.table['https://main.test/a.xml'] = RSS(item('Old1', 'o') + item('Old2', 'o'));
  r = await t.run();
  assert.equal(r.ok, true);
  assert.equal(r.reserve, undefined);
  assert.equal(await t.title(), 'Old1\nOld2');
  assert.deepEqual((await fs.readdir(path.join(t.out, 'News'))).sort(), ['00001.JPG', '00002.JPG']);
});

test('age limit "empty": files emptied, no images; the transform of the feed is not applied to the reserve text', async () => {
  const t = await setup({ ageLimit: { enabled: true, hours: 1, mode: 'empty' } });
  t.table['https://main.test/a.xml'] = RSS(item('Old1', 'o'));
  await t.run();
  t.table['https://main.test/a.xml'] = new Error('down');
  t.advance(2 * H);
  const r = await t.run();
  assert.equal(r.reserve, 'empty');
  assert.equal(await t.title(), '');
  assert.deepEqual(await fs.readdir(path.join(t.out, 'News')), []);
  const t2 = await setup({ ageLimit: { enabled: true, hours: 1, text: 'Reserve' } });
  t2.p.feeds[0].transform = { replace: [], case: 'upper', prefix: 'X - ', suffix: '', maxTitleChars: 0, maxDescChars: 0 };
  t2.table['https://main.test/a.xml'] = new Error('down');
  await t2.run(); // never worked: the clock starts at the first failure
  t2.advance(2 * H);
  assert.equal((await t2.run()).reserve, 'text');
  assert.equal(await t2.title(), 'Reserve');
});

test('age limit counts from the last good download, also after a restart (state exported and imported)', async () => {
  const t = await setup({ ageLimit: { enabled: true, hours: 6, mode: 'text', text: 'Back soon' } });
  t.table['https://main.test/a.xml'] = RSS(item('Old', 'o'));
  await t.run();
  const saved = JSON.parse(JSON.stringify(t.engine.exportState()));
  t.advance(7 * H);
  const e2 = createEngine({ log: () => {}, get: async () => { throw new Error('down'); }, builtinPlaceholder: async () => PNG, now: () => 1_800_000_000_000 + 7 * H, retryDelayMs: 1, retries: 1 });
  e2.importState(saved);
  const r = (await e2.runProfile(t.p, () => {}, { all: true })).f1;
  assert.equal(r.reserve, 'text'); // 7 h after the last good download, even though this engine saw only failures
});

// Saving files through the host's `downloads` capability (the artifact frame blocks page-started downloads).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { saveFile, resetDownloadsApi } from '../../src/ui/save-file.ts';

const G = globalThis as { claude?: unknown };
afterEach(() => { delete G.claude; resetDownloadsApi(); });
function host(downloads: unknown) { const asked: string[] = []; G.claude = { use: async (n: string) => { asked.push(n); return n === 'downloads' ? downloads : null; } }; return asked; }

test('saves through claude.use("downloads").save with the filename and text', async () => {
  const saved: { filename: string; data: unknown }[] = [];
  const asked = host({ save: async (r: { filename: string; data: unknown }) => { saved.push(r); return { status: 'saved' }; } });
  assert.equal(await saveFile('riftforge-game.json', '{"a":1}'), 'saved');
  assert.deepEqual(asked, ['downloads']);
  assert.deepEqual(saved, [{ filename: 'riftforge-game.json', data: '{"a":1}' }]);
  assert.equal(await saveFile('b.txt', 'x'), 'saved');
  assert.deepEqual(asked, ['downloads'], 'the namespace is asked for once');
});

test('the viewer declining is reported as declined; other errors as failed', async () => {
  host({ save: async () => { throw { code: 'declined', message: 'no' }; } });
  assert.equal(await saveFile('a.txt', 'x'), 'declined');
  resetDownloadsApi();
  host({ save: async () => { throw { code: 'rejected_extension', message: 'no' }; } });
  assert.equal(await saveFile('a.txt', 'x'), 'failed');
});

test('inside the artifact without the capability: failed (the caller shows the copy dialog)', async () => {
  host(null);
  assert.equal(await saveFile('a.txt', 'x'), 'failed');
});

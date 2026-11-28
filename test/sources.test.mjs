import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { folder, inspectSamples } from '../scripts/inspect-samples.mjs';
import { createHash } from 'node:crypto';

test('本地来源可读且样本引用可定位', async () => {
  const packet = await inspectSamples();
  assert.ok(packet.tables.every(table => table.rows.length > 0));
  const [audio, speakers, requests] = packet.tables.map(t => t.rows);
  for (const clip of audio) {
    const bytes = await readFile(new URL(clip.path, folder));
    assert.equal(bytes.subarray(0, 4).toString(), 'RIFF');
    assert.equal(bytes.readUInt32LE(24), 8000);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), clip.sha256);
    assert.equal((bytes.length - 44) / 16, clip.durationMs);
  }
  assert.ok(speakers.every(s => audio.some(a => a.session === s.session)));
  assert.ok(requests.every(r => audio.some(a => a.session === r.session)));
});

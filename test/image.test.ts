import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

const script = new URL('../scripts/package-image.mjs', import.meta.url).pathname;

test('packages a derived Dockerfile pinned to the supplied image digest', () => {
  const folder = mkdtempSync(join(tmpdir(), 'mempengy-image-'));
  const image = `ghcr.io/mempengy/mempengy-work-server@sha256:${'a'.repeat(64)}`;
  try {
    execFileSync(process.execPath, [script, image, folder]);
    assert.match(readFileSync(join(folder, 'Dockerfile'), 'utf8'), new RegExp(`^FROM ${image}`));
    assert.match(readFileSync(join(folder, 'Dockerfile'), 'utf8'), /bootstrap\.mjs/);
    assert.ok(readFileSync(join(folder, 'bootstrap.mjs')).length > 0);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('rejects mutable tags and Dockerfile injection', () => {
  for (const reference of ['ghcr.io/mempengy/work:latest', `ghcr.io/x@sha256:${'a'.repeat(64)}\nRUN touch /tmp/test`]) {
    const result = spawnSync(process.execPath, [script, reference, tmpdir()]);
    assert.notEqual(result.status, 0);
  }
});

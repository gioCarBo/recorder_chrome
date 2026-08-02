import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));

test('manifest declares the actual Chrome compatibility floor', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.ok(Number(manifest.minimum_chrome_version) >= 116);
});

test('manifest follows least privilege', () => {
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.permissions.includes('scripting'), false);
  assert.equal(manifest.web_accessible_resources, undefined);

  for (const permission of [
    'activeTab',
    'downloads',
    'offscreen',
    'storage',
    'tabCapture',
    'unlimitedStorage'
  ]) {
    assert.equal(manifest.permissions.includes(permission), true);
  }
});

test('all declared runtime entry points exist', () => {
  const paths = [
    manifest.action.default_popup,
    manifest.background.service_worker,
    ...Object.values(manifest.action.default_icon),
    ...Object.values(manifest.icons)
  ];

  for (const path of paths) {
    assert.equal(existsSync(resolve(root, path)), true, `${path} is missing`);
  }
});


import assert from 'node:assert/strict';
import test from 'node:test';

import { validateCapturableTab } from '../shared/tab-validation.js';

test('accepts ordinary web tabs', () => {
  const result = validateCapturableTab({
    id: 42,
    url: 'https://example.com/watch?v=chrome%3A%2F%2Fsettings'
  });

  assert.equal(result.ok, true);
  assert.equal(result.tabId, 42);
});

test('accepts file tabs when Chrome exposes their URL', () => {
  assert.equal(
    validateCapturableTab({ id: 7, url: 'file:///tmp/audio.html' }).ok,
    true
  );
});

test('rejects missing and inaccessible tab URLs', () => {
  assert.match(validateCapturableTab(undefined).error, /active tab/i);
  assert.match(validateCapturableTab({ id: 1 }).error, /does not allow/i);
});

test('rejects internal Chrome schemes without substring false positives', () => {
  const internal = validateCapturableTab({
    id: 1,
    url: 'chrome://settings/'
  });
  const ordinary = validateCapturableTab({
    id: 2,
    url: 'https://example.com/?next=chrome://settings/'
  });

  assert.equal(internal.ok, false);
  assert.equal(ordinary.ok, true);
});

test('rejects both current and legacy Chrome Web Store hosts', () => {
  for (const url of [
    'https://chromewebstore.google.com/detail/example',
    'https://chrome.google.com/webstore/detail/example'
  ]) {
    assert.equal(validateCapturableTab({ id: 1, url }).ok, false);
  }
});


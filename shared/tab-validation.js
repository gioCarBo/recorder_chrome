const CAPTURABLE_PROTOCOLS = new Set(['http:', 'https:', 'file:']);
const BLOCKED_HOSTS = new Set([
  'chrome.google.com',
  'chromewebstore.google.com'
]);

export function validateCapturableTab(tab) {
  if (!tab || !Number.isInteger(tab.id)) {
    return { ok: false, error: 'No active tab found' };
  }

  if (typeof tab.url !== 'string' || tab.url.length === 0) {
    return {
      ok: false,
      error: 'Chrome does not allow this page to be captured'
    };
  }

  let url;
  try {
    url = new URL(tab.url);
  } catch {
    return { ok: false, error: 'The active tab has an invalid URL' };
  }

  if (!CAPTURABLE_PROTOCOLS.has(url.protocol)) {
    return {
      ok: false,
      error: `Pages using the ${url.protocol} scheme cannot be captured`
    };
  }

  if (BLOCKED_HOSTS.has(url.hostname)) {
    return {
      ok: false,
      error: 'The Chrome Web Store cannot be captured'
    };
  }

  return { ok: true, tabId: tab.id, url };
}


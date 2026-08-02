# Tab & Mic Audio Recorder

A Manifest V3 Chrome extension that records the active tab, optionally mixed
with microphone audio, into a local WebM/Opus or MP3 file. Audio never leaves the
browser: chunks are staged in extension-owned IndexedDB and the completed
recording is saved through Chrome's Downloads API.

## Requirements

- Google Chrome 116 or newer
- An active `http:`, `https:`, or user-enabled `file:` tab
- Microphone permission for the extension when **Include microphone** is enabled

## Install for development

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Select **Load unpacked** and choose this repository.
4. Open a capturable tab, select the extension, choose whether to include the
   microphone and output format, then start recording.

Chrome suppresses captured tab audio by default. The offscreen document routes
the captured stream back to the default output so the tab remains audible.

## Lifecycle

The service worker is the authoritative coordinator. A recording moves through
`IDLE`, `STARTING`, `RECORDING`, `STOPPING`, `FINALIZING`, `DOWNLOADING`, and
`ERROR`. Every command and persisted chunk is associated with a unique
recording ID, so an earlier finalization cannot modify a later recording.

The offscreen document owns `MediaRecorder`, audio mixing, Blob URLs, and the
recording's IndexedDB chunks. Data is deleted only after Chrome confirms that
the download completed or the user explicitly discards a recoverable recording.

If saving is interrupted, reopen the popup and use **Retry download**. Do not
reload or disable the extension while it is recording or recovering a file.
If no audio chunk was produced, the extension offers only **Discard**, avoiding
empty downloads and futile retries.

MP3 is encoded locally after capture with the bundled `lamejs` encoder. MP3
conversion takes longer than WebM/Opus and needs enough memory for the decoded
recording.

## Development

```sh
npm install
npm run check
npm run package
```

`npm run check` runs ESLint and the Node test suite. `npm run package` creates a
minimal release ZIP under `dist/`. End-to-end tests require an
unbranded Chromium or Chrome for Testing build because branded Google Chrome may
reject command-line loading of unpacked extensions.

## Permissions

- `activeTab`: inspect only the tab on which the user invoked the extension.
- `tabCapture`: capture that tab's audio after the user gesture.
- `offscreen`: host Web Audio and MediaRecorder outside the popup lifecycle.
- `downloads`: save the completed recording locally.
- `storage`: retain lifecycle and download state across service-worker and
  browser restarts.
- `unlimitedStorage`: protect long local recordings from normal origin quota
  eviction while they are waiting to be downloaded.

The extension does not request persistent host access and does not inject code
into web pages. See [PRIVACY.md](PRIVACY.md).

## Manual release checklist

- Run `npm ci && npm run check`.
- Test start/stop both with and without microphone, denied microphone, closed
  captured tab, interrupted download, retry, discard, and a recording longer
  than one hour.
- Load the unpacked extension in the minimum supported Chrome version.
- Run `npm run package`; do not zip the repository root manually.

The release package includes `vendor/lamejs.LICENSE` for the bundled LGPL-3.0
[`lamejs`](https://github.com/zhuker/lamejs) encoder. LAME acknowledgement:
https://lame.sourceforge.net.

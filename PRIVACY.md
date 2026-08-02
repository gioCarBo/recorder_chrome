# Privacy

Tab & Mic Audio Recorder processes audio locally in the browser.

- Tab audio is recorded in an extension offscreen document. Microphone audio is
  captured and mixed only when the user enables **Include microphone**.
- Recording chunks are stored temporarily in extension-owned IndexedDB.
- Recording preferences, lifecycle state, and download identifiers are stored
  in extension-local storage so choices persist and interrupted work can be
  reconciled after a browser restart.
- Completed recordings are written to the user's Downloads folder.
- No audio, browsing history, tab contents, analytics, or identifiers are sent
  to a remote service.
- The extension does not request access to all websites and does not inject
  scripts into visited pages.

Microphone access is requested only after the user starts a recording with
**Include microphone** enabled or opens the dedicated permission page.
Permission-check streams are stopped immediately.
The active recording stream is stopped during finalization, failure cleanup, or
when the captured tab closes.

If a download is interrupted, local chunks may be retained so the user can retry
or explicitly discard the recording. Successful and discarded recordings are
removed from extension storage.

Uninstalling, disabling, reloading, or updating the extension may make an active
or recoverable recording unavailable. Chrome controls the final downloaded file,
microphone permission, extension storage, and download history.

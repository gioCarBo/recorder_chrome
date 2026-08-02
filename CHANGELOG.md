# Changelog

## Unreleased

- Added a persistent **Include microphone** control; tab-only recordings no
  longer request or capture microphone audio.

## 1.1.0

- Added a serialized recording lifecycle with explicit finalization and download
  states.
- Made recording state durable across worker/browser restarts and kept audio
  chunks isolated per recording.
- Added download retry/discard controls and top-level download reconciliation.
- Prevented duplicate recorder starts and non-idempotent stream-ID retries.
- Reconciled lost START/STOP responses and existing in-progress downloads.
- Rejected empty recordings and froze duration when capture stops.
- Fixed microphone permission stream leaks and silent microphone fallback.
- Limited level monitoring to an open popup and improved popup accessibility.
- Reduced host privileges and declared the minimum supported Chrome version.
- Added linting, automated tests, privacy documentation, and release guidance.

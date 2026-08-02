import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
const outputDirectory = resolve(root, 'dist');
const output = resolve(
  outputDirectory,
  `tab-mic-audio-recorder-${manifest.version}.zip`
);

const runtimeFiles = [
  'manifest.json',
  'background',
  'offscreen',
  'popup',
  'shared',
  'vendor',
  'request_permission.html',
  'request_permission.js',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
  'PRIVACY.md'
];

mkdirSync(outputDirectory, { recursive: true });
rmSync(output, { force: true });

const result = spawnSync('zip', ['-r', '-9', output, ...runtimeFiles], {
  cwd: root,
  encoding: 'utf8'
});

if (result.status !== 0) {
  process.stderr.write(result.stderr || 'Failed to create extension package\n');
  process.exit(result.status ?? 1);
}

process.stdout.write(`${output}\n`);

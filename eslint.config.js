const browserGlobals = {
  AudioContext: "readonly",
  Blob: "readonly",
  IDBKeyRange: "readonly",
  MediaRecorder: "readonly",
  URL: "readonly",
  Uint8Array: "readonly",
  chrome: "readonly",
  clearInterval: "readonly",
  clearTimeout: "readonly",
  console: "readonly",
  crypto: "readonly",
  document: "readonly",
  indexedDB: "readonly",
  navigator: "readonly",
  process: "readonly",
  setInterval: "readonly",
  setTimeout: "readonly",
  window: "readonly",
  Worker: "readonly",
  Float32Array: "readonly",
  Int16Array: "readonly",
  importScripts: "readonly",
  self: "readonly",
  lamejs: "readonly"
};

export default [
  {
    ignores: ["node_modules/**", "vendor/**", "coverage/**"]
  },
  {
    files: ["**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: browserGlobals
    },
    linterOptions: {
      reportUnusedDisableDirectives: "error"
    },
    rules: {
      "eqeqeq": ["error", "always"],
      "no-constant-condition": "error",
      "no-dupe-keys": "error",
      "no-throw-literal": "error",
      "no-unreachable": "error",
      "no-unused-vars": ["error", { "argsIgnorePattern": "^_", "caughtErrors": "none" }],
      "no-undef": "error"
    }
  }
];

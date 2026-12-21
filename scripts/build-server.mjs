#!/usr/bin/env node
// Bundles the Node-side server for the Electron utility process and the CLI for the
// desktop argv mode and packaging: packages/server/dist/server.js, cli.js, and chunks.
//
// The entry stays small because the vendor adapters are imported on first use
// (`await import('@tuffcode/adapters/claude')` and friends): esbuild splitting turns
// each of those into its own chunk, so a launch that never runs a Claude, Codex or ACP
// thread never parses the Claude Agent SDK or the ACP SDK.
//
// Externals are deliberately narrow: node-pty ships prebuilds that must stay on
// disk, and every `node:` builtin (node:sqlite included) is provided by the
// runtime. Everything else, workspace packages included, is bundled.
import { rmSync } from 'node:fs';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// Stale chunks from the previous build would otherwise pile up next to the new ones.
rmSync(new URL('../packages/server/dist/chunks/', import.meta.url), {
  recursive: true,
  force: true,
});

try {
  await build({
    absWorkingDir: root,
    // `server` is the Electron utility process bundle; `cli` is the terminal entry
    // point the desktop argv mode spawns and that `node dist/cli.js` runs directly.
    entryPoints: {
      server: 'packages/server/src/index.ts',
      cli: 'packages/server/src/cli/entry.ts',
    },
    outdir: 'packages/server/dist',
    entryNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    splitting: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: false,
    minify: false,
    // `node:` builtins are external automatically on platform node. `*.node` and
    // `cpu-features` keep ssh2's optional native accelerator and its optional
    // dependency out of the bundle: both are required inside try/catch upstream, so
    // the runtime falls back to ssh2's pure JS cipher path when they are absent.
    external: ['node-pty', '*.node', 'cpu-features'],
    // `ws` is CommonJS and requires Node builtins lazily at runtime. ESM output
    // has no `require`, so esbuild's shim would throw "Dynamic require of
    // events is not supported"; a real require from import.meta.url fixes it.
    // import.meta.url itself is preserved natively by ESM output.
    banner: {
      js: "import { createRequire as __tuffcodeCreateRequire } from 'node:module'; const require = __tuffcodeCreateRequire(import.meta.url);",
    },
    logLevel: 'warning',
  });
} catch (error) {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`server build failed:\n${message}\n`);
  process.exit(1);
}

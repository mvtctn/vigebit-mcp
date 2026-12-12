#!/usr/bin/env node
/**
 * Dedicated MCP stdio entry point (invoked via `npx -y vigebit mcp` or installed `vigebit-mcp` bin).
 * Prepends `mcp` to process.argv so AI coding agents (Claude Code, Cursor, Codex, Antigravity)
 * can connect with zero local installation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (!process.env.VGIT_API_URL && !process.env.VIBEGIT_API_URL) {
  process.env.VGIT_API_URL = 'https://api.vigebit.com';
}

const args = process.argv.slice(2);
if (args[0] !== 'mcp') {
  process.argv = [process.argv[0], process.argv[1], 'mcp', ...args];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const bundled = path.resolve(here, '../dist/vgit-cli.mjs');
const monorepo = path.resolve(here, '../../../scripts/vgit-cli.mjs');
const target = fs.existsSync(bundled) ? bundled : monorepo;

if (!fs.existsSync(target)) {
  console.error('[vigebit-mcp] CLI bundle not found. Reinstall the package or run `npm run sync`.');
  process.exit(1);
}

await import(pathToFileURL(target).href);

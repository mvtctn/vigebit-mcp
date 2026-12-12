#!/usr/bin/env node
/**
 * Entry point for `npx vigebit` / `vigebit` / `vgit` installed from npm.
 * Defaults to the global Vigebit API (`https://api.vigebit.com`) unless overridden.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (!process.env.VGIT_API_URL && !process.env.VIBEGIT_API_URL) {
  process.env.VGIT_API_URL = 'https://api.vigebit.com';
}

const here = path.dirname(fileURLToPath(import.meta.url));
const bundled = path.resolve(here, '../dist/vgit-cli.mjs');
const monorepo = path.resolve(here, '../../../scripts/vgit-cli.mjs');
const target = fs.existsSync(bundled) ? bundled : monorepo;

if (!fs.existsSync(target)) {
  console.error('[vigebit] CLI bundle not found. Reinstall the package or run `npm run sync`.');
  process.exit(1);
}

await import(pathToFileURL(target).href);

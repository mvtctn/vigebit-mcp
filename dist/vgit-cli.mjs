#!/usr/bin/env node
/**
 * VibeGit CLI (`vgit`)
 * Hỗ trợ:
 *   vgit create [mau] [ten-app] [--deploy]   (app mới từ mẫu: landing, blog, crud, form, nextjs)
 *   vgit init <user> <ten-app> [thu-muc]
 *   vgit commit -m "<noi-dung>" [--build] [--dir <thu-muc>]
 *   vgit push
 *   vgit status
 *   vgit mcp [install]   (MCP server cho AI agent)
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const CWD = process.cwd();
const VGIT_DIR = path.join(CWD, '.vgit');
const CONFIG_FILE = path.join(VGIT_DIR, 'config.json');
const STAGED_ZIP = path.join(VGIT_DIR, 'staged-artifact.zip');
const STAGED_META = path.join(VGIT_DIR, 'staged-commit.json');
const LAST_ERROR_FILE = path.join(VGIT_DIR, 'last-error.md');
const SELF_PATH = fileURLToPath(import.meta.url);

// Global persistent credentials (tương tự ~/.vercel/auth.json & ~/.git-credentials)
const GLOBAL_VGIT_DIR = path.join(os.homedir(), '.vibegit');
const CREDENTIALS_FILE = path.join(GLOBAL_VGIT_DIR, 'credentials.json');
const GLOBAL_CONFIG_FILE = path.join(GLOBAL_VGIT_DIR, 'config.json');
const GLOBAL_BIN_DIR = path.join(GLOBAL_VGIT_DIR, 'bin');

const IS_WIN = process.platform === 'win32';
/** Cách gọi vgit in trong hướng dẫn: Windows dùng shim .\vgit.cmd, macOS/Linux gọi lệnh vgit trên PATH. */
const VGIT = IS_WIN ? '.\\vgit.cmd' : 'vgit';
const VGIT_COL = VGIT.padEnd(10);

function readGlobalConfig() {
  try {
    return JSON.parse(fs.readFileSync(GLOBAL_CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Ngôn ngữ của vgit (CLI, MCP, mẫu web): `--lang en|vi` > biến VGIT_LANG > "lang" trong ~/.vibegit/config.json > tiếng Anh.
 * `--lang` được gỡ khỏi tham số trước khi chia lệnh, đặt ở đâu cũng được (`vgit --lang vi deploy`, `vgit create spa-salon --lang vi`).
 */
const { CLI_LANG, CLI_ARGS } = (() => {
  const args = process.argv.slice(2);
  let flag = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--lang') {
      flag = args[i + 1] ?? '';
      args.splice(i, 2);
      i--;
    } else if (args[i].startsWith('--lang=')) {
      flag = args[i].slice('--lang='.length);
      args.splice(i, 1);
      i--;
    }
  }
  const raw = String(flag || process.env.VGIT_LANG || readGlobalConfig().lang || '').trim().toLowerCase();
  return { CLI_LANG: raw.startsWith('vi') ? 'vi' : 'en', CLI_ARGS: args };
})();
const VGIT_LANG_ENV = String(process.env.VGIT_LANG ?? '').trim().toLowerCase();
// Tiến trình con (vgit chạy lại chính nó từ MCP / ci-deploy) dùng cùng ngôn ngữ.
process.env.VGIT_LANG = CLI_LANG;

/**
 * Tên thương hiệu theo tên miền API đang dùng: api.vigebit.com -> "Vigebit", api.vibegit.net -> "VibeGit"
 * (mỗi nơi chỉ 1 tên, như web). Đặt lại ngay sau DEFAULT_API bên dưới.
 */
let BRAND_NAME = 'VibeGit';
const withBrand = (s) => (BRAND_NAME === 'VibeGit' || typeof s !== 'string' ? s : s.replace(/(?<![\w-])VibeGit(?![\w-])/g, BRAND_NAME));

/** Chọn chuỗi theo ngôn ngữ: L('English', 'Tiếng Việt'). Chữ "VibeGit" đổi theo tên thương hiệu của API. */
const L = (en, vi) => withBrand(CLI_LANG === 'vi' ? vi : en);

/** fetch tới VibeGit API: kèm ngôn ngữ để API trả thông báo lỗi đúng tiếng (X-Vgit-Lang, Accept-Language). */
function apiFetch(url, init = {}) {
  const headers = new Headers(init.headers ?? {});
  if (!headers.has('X-Vgit-Lang')) headers.set('X-Vgit-Lang', CLI_LANG);
  if (!headers.has('Accept-Language')) headers.set('Accept-Language', CLI_LANG);
  return fetch(url, { ...init, headers });
}

// Địa chỉ API: biến môi trường (VGIT_API_URL hoặc VIBEGIT_API_URL) > cấu hình khi cài (vgit install --api) > mặc định.
// Mặc định: https://api.vigebit.com. Máy đã cài với api.vibegit.net vẫn giữ nguyên (2 tên miền cùng 1 nền tảng).
// Chạy từ repo VibeGit (có apps/api bên cạnh scripts/) -> API local để dev.
const ENV_API = (process.env.VGIT_API_URL || process.env.VIBEGIT_API_URL || '').trim() || undefined;
const PUBLIC_DEFAULT_API = 'https://api.vigebit.com';
const RUNNING_FROM_REPO = (() => {
  try {
    return fs.existsSync(path.join(path.dirname(SELF_PATH), '..', 'apps', 'api', 'package.json'));
  } catch {
    return false;
  }
})();
const DEFAULT_API = ENV_API ?? readGlobalConfig().apiUrl ?? (RUNNING_FROM_REPO ? 'http://localhost:4000' : PUBLIC_DEFAULT_API);
try {
  if (/(^|\.)vigebit\.(com|app|localhost)$/i.test(new URL(DEFAULT_API).hostname)) BRAND_NAME = 'Vigebit';
} catch {
  /* URL lạ -> giữ VibeGit */
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.vgit', '.turbo', '.vercel', '__pycache__']);

// CRC32 lookup table for standard PKZIP
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Pure Node.js PKZIP builder (Zero external npm dependencies)
 */
function buildZipBuffer(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const rawBuf = entry.buffer;
    const compressed = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += 30 + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDirBuf, eocd]);
}

/**
 * File bí mật không bao giờ được đóng gói lên server (sẽ bị phục vụ công khai qua link live):
 * .env* (trừ .env.example/.sample/.template), khóa riêng, khóa SSH, .npmrc, .git-credentials, .netrc...
 * Secret của app nạp bằng `vgit env push` (mã hóa trong .vault).
 */
function isSecretFile(relPath) {
  const segments = relPath.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
  if (segments.some((s) => s === '.ssh')) return true;
  const base = segments[segments.length - 1] ?? '';
  if (/^\.env(\..+)?$/.test(base) && !/\.(example|sample|template)$/.test(base)) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore)$/.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/.test(base)) return true;
  return ['.npmrc', '.pypirc', '.git-credentials', '.netrc', '.htpasswd'].includes(base);
}

/** File bí mật đã bị bỏ qua khi gom file (để cảnh báo người dùng). */
const skippedSecretFiles = new Set();
const skippedBuildCache = new Set();

/** Thư mục build/cache: bỏ qua khi chỉ cần quét mã nguồn (tìm file .sql, đoán bảng VibeDB). */
const BUILD_OUTPUT_DIRS = new Set(['.next', 'dist', 'out', 'build', '.output', '.svelte-kit', 'coverage']);

/**
 * @param opts.includeNodeModules  true cho gói Next.js standalone (node_modules đã được trace, bắt buộc để server.js chạy)
 * @param opts.sourceOnly          true khi chỉ quét mã nguồn: bỏ qua thư mục build/cache
 */
function collectFiles(rootDir, baseDir, out, opts = {}) {
  if (!fs.existsSync(rootDir)) return;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) && !(opts.includeNodeModules && entry.name === 'node_modules')) continue;
    if (opts.sourceOnly && entry.isDirectory() && BUILD_OUTPUT_DIRS.has(entry.name)) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      // Cache build của Next.js (có khi > 1 GB) đôi khi bị trace vào .next/standalone — app chạy không cần
      if (entry.name === 'cache' && path.basename(rootDir) === '.next') {
        skippedBuildCache.add(path.relative(baseDir, full).replace(/\\/g, '/'));
        continue;
      }
      collectFiles(full, baseDir, out, opts);
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      if (isSecretFile(rel)) {
        skippedSecretFiles.add(rel);
        continue;
      }
      out.push({ name: rel, buffer: fs.readFileSync(full) });
    }
  }
}

/**
 * Chủ app cần thao tác: theo .vgit/config.json (ownerHandle) nếu có — cộng tác viên được mời thao tác trên
 * app của người khác (`vgit init <chu-app> <ten-app>`). Không có / "me" → tài khoản đang đăng nhập.
 */
function appOwner(cfgOwner, creds) {
  const o = String(cfgOwner || '').trim().toLowerCase().replace(/^@/, '');
  if (o && o !== 'me' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(o)) return o;
  return creds?.handle || o;
}

function readGlobalCredentials() {
  if (process.env.VIBEGIT_TOKEN) {
    return { token: process.env.VIBEGIT_TOKEN, handle: process.env.VIBEGIT_USER || 'ci-runner', mode: 'env-ci' };
  }
  if (fs.existsSync(CREDENTIALS_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8'));
    } catch {
      return null;
    }
  }
  return null;
}

function saveGlobalCredentials(creds) {
  fs.mkdirSync(GLOBAL_VGIT_DIR, { recursive: true });
  fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(creds, null, 2), { encoding: 'utf8', mode: 0o600 });
}

// ===========================================================================
// NHẬN DIỆN DỰ ÁN (framework, trình quản lý gói, thư mục build, .env, Vercel)
// ===========================================================================

const ENV_FILE_CANDIDATES = ['.env', '.env.local', '.env.production', '.env.production.local'];

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Có dùng window.VibeDB / Supabase trong mã nguồn không (quét nhanh, bỏ node_modules & thư mục build). */
function scanSourceUsage(dir) {
  const usage = { vibedb: false, supabase: false };
  const walk = (d, depth) => {
    if (depth > 6 || (usage.vibedb && usage.supabase)) return;
    let list = [];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (SKIP_DIRS.has(e.name) || BUILD_OUTPUT_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (/\.(html|js|jsx|ts|tsx|mjs|vue|svelte|astro)$/i.test(e.name)) {
        let txt = '';
        try {
          txt = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (/VibeDB\.(from|sql|proxy)\(/.test(txt)) usage.vibedb = true;
        if (/@supabase\/(supabase-js|ssr)|createClient\(\s*process\.env\.(NEXT_PUBLIC_|VITE_)?SUPABASE/.test(txt)) usage.supabase = true;
      }
    }
  };
  walk(dir, 0);
  return usage;
}

/**
 * Xem mã nguồn để biết cách build & đóng gói. Trả về mô tả + danh sách cảnh báo.
 * framework: next | vite | cra | astro | sveltekit | nuxt | remix | angular | vue-cli | gatsby | node-build
 *            | static (HTML thuần) | node-server (chưa hỗ trợ) | unknown
 */
function detectProject(dir) {
  const det = {
    dir,
    framework: 'unknown',
    label: L('Unknown', 'Không xác định'),
    pm: 'npm',
    pkg: null,
    buildScript: '',
    outputCandidates: [],
    staticRoot: '',
    nextConfigFile: '',
    nextOutput: '',
    envFiles: ENV_FILE_CANDIDATES.filter((f) => fs.existsSync(path.join(dir, f))),
    hasNodeModules: fs.existsSync(path.join(dir, 'node_modules')),
    usage: scanSourceUsage(dir),
    warnings: [],
  };

  if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) det.pm = 'pnpm';
  else if (fs.existsSync(path.join(dir, 'yarn.lock'))) det.pm = 'yarn';
  else if (fs.existsSync(path.join(dir, 'bun.lockb')) || fs.existsSync(path.join(dir, 'bun.lock'))) det.pm = 'bun';

  const pkg = readJsonSafe(path.join(dir, 'package.json'));
  det.pkg = pkg;
  if (!pkg) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      Object.assign(det, { framework: 'static', label: L('Static HTML', 'HTML tĩnh'), staticRoot: '.' });
    } else {
      for (const sub of ['public', 'dist', 'build', 'www', 'site']) {
        if (fs.existsSync(path.join(dir, sub, 'index.html'))) {
          Object.assign(det, { framework: 'static', label: L(`Static HTML (${sub}/)`, `HTML tĩnh (${sub}/)`), staticRoot: sub });
          break;
        }
      }
    }
    return finishDetection(det);
  }

  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  det.buildScript = pkg.scripts?.build ?? '';
  const set = (framework, label, outputs) => Object.assign(det, { framework, label, outputCandidates: outputs });

  if (deps.next) set('next', `Next.js ${String(deps.next).replace(/^[\^~]/, '')}`, ['.next/standalone']);
  else if (deps['@sveltejs/kit']) set('sveltekit', 'SvelteKit', ['build']);
  else if (deps.nuxt) set('nuxt', 'Nuxt', ['.output/public', 'dist']);
  else if (deps.astro) set('astro', 'Astro', ['dist']);
  else if (deps['@remix-run/dev'] || deps['@react-router/dev']) set('remix', 'Remix / React Router', ['build/client', 'dist']);
  else if (deps['@angular/core']) set('angular', 'Angular', ['dist']);
  else if (deps.gatsby) set('gatsby', 'Gatsby', ['public']);
  else if (deps.vite) set('vite', `Vite${deps.react ? ' + React' : deps.vue ? ' + Vue' : deps.svelte ? ' + Svelte' : ''}`, ['dist']);
  else if (deps['react-scripts']) set('cra', 'Create React App', ['build']);
  else if (deps['@vue/cli-service']) set('vue-cli', 'Vue CLI', ['dist']);
  else if (det.buildScript) set('node-build', L('Node project with a build script', 'Dự án Node có script build'), ['dist', 'out', 'build', 'public']);
  else if (deps.express || deps.fastify || deps.koa || deps.hono || pkg.scripts?.start) set('node-server', L('Node server (Express/Fastify/…)', 'Server Node (Express/Fastify/…)'), []);
  else if (fs.existsSync(path.join(dir, 'index.html'))) Object.assign(det, { framework: 'static', label: L('Static HTML', 'HTML tĩnh'), staticRoot: '.' });

  if (det.framework === 'next') {
    det.nextConfigFile = ['next.config.ts', 'next.config.mjs', 'next.config.js', 'next.config.cjs'].find((f) => fs.existsSync(path.join(dir, f))) ?? '';
    if (det.nextConfigFile) {
      const txt = fs.readFileSync(path.join(dir, det.nextConfigFile), 'utf8');
      const m = txt.match(/output\s*:\s*['"`](standalone|export)['"`]/);
      det.nextOutput = m ? m[1] : '';
      if (det.nextOutput === 'export') det.outputCandidates = ['out'];
    }
  }
  if (det.framework === 'nuxt' && !/generate/.test(det.buildScript)) {
    det.warnings.push(L('Nuxt: VibeGit runs the static build. Change the build script to "nuxt generate" (outputs .output/public).', 'Nuxt: VibeGit chạy bản tĩnh. Đổi script build thành "nuxt generate" (ra .output/public).'));
  }
  if (det.framework === 'sveltekit') {
    det.warnings.push(L('SvelteKit: needs @sveltejs/adapter-static (fallback: "index.html") to output the build/ folder.', 'SvelteKit: cần @sveltejs/adapter-static (fallback: "index.html") để ra thư mục build/.'));
  }
  return finishDetection(det);
}

/** Thư mục con (sâu tối đa 2 cấp) có package.json hoặc index.html — gợi ý --dir cho monorepo. */
function findSubProjectDirs(dir) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > 2 || out.length >= 5) return;
    let list = [];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name) || BUILD_OUTPUT_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      if (fs.existsSync(path.join(full, 'package.json')) || fs.existsSync(path.join(full, 'index.html'))) {
        out.push(path.relative(dir, full).replace(/\\/g, '/'));
      } else {
        walk(full, depth + 1);
      }
    }
  };
  walk(dir, 1);
  return out;
}

/** Thư mục con deploy được (bỏ server Node thuần / package.json hỏng), kèm framework đã nhận diện. */
function findSubProjects(dir) {
  return findSubProjectDirs(dir)
    .map((rel) => ({ rel, det: detectProject(path.join(dir, rel)) }))
    .filter((s) => !['unknown', 'node-server'].includes(s.det.framework));
}

/** Monorepo: chọn thư mục con để deploy (1 lựa chọn → tự chọn; nhiều → hỏi nếu đang ở terminal). */
async function pickSubProject(subs) {
  if (subs.length === 1) {
    console.log(L(`\n➡️  [vgit] The root folder is not a web project — picking subfolder "${subs[0].rel}" (${subs[0].det.label}).`, `\n➡️  [vgit] Thư mục gốc không phải dự án web — tự chọn thư mục con "${subs[0].rel}" (${subs[0].det.label}).`));
    return subs[0].rel;
  }
  if (subs.length === 0 || !process.stdin.isTTY || !process.stdout.isTTY) return '';
  console.log(L('\n📦 [vgit] This folder contains several web projects. Pick the one to deploy:', '\n📦 [vgit] Thư mục này chứa nhiều dự án web. Chọn dự án cần deploy:'));
  subs.forEach((s, i) => console.log(`  ${i + 1}. ${s.rel}  (${s.det.label})`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ans = (await rl.question(L(`Enter a number (1-${subs.length}, Enter = 1): `, `Nhập số (1-${subs.length}, Enter = 1): `))).trim();
    const n = ans === '' ? 1 : Number(ans);
    return Number.isInteger(n) && n >= 1 && n <= subs.length ? subs[n - 1].rel : '';
  } finally {
    rl.close();
  }
}

function finishDetection(det) {
  const vercel = readJsonSafe(path.join(det.dir, 'vercel.json'));
  if (vercel) {
    const keys = ['rewrites', 'redirects', 'headers', 'crons', 'functions'].filter((k) => vercel[k]);
    if (keys.length) {
      det.warnings.push(
        L(`vercel.json has ${keys.join(', ')}: VibeGit does not read this file.`, `vercel.json có ${keys.join(', ')}: VibeGit không đọc file này.`) +
          (det.framework === 'next' ? L(' Move rewrites/redirects/headers to next.config.', ' Chuyển rewrites/redirects/headers sang next.config.') : '') +
          (keys.includes('crons') ? L(' Crons must run on another service.', ' Cron cần chạy bằng dịch vụ khác.') : ''),
      );
    }
  }
  if (det.pkg) {
    const deps = { ...(det.pkg.dependencies ?? {}), ...(det.pkg.devDependencies ?? {}) };
    const vercelOnly = ['@vercel/kv', '@vercel/blob', '@vercel/postgres', '@vercel/edge-config'].filter((d) => deps[d]);
    if (vercelOnly.length) det.warnings.push(L(`Uses Vercel-only services (${vercelOnly.join(', ')}): they won't work outside Vercel without a token.`, `Dùng dịch vụ riêng của Vercel (${vercelOnly.join(', ')}): sẽ không chạy ngoài Vercel nếu thiếu token.`));
  }
  if (det.usage.supabase && !det.usage.vibedb) {
    det.warnings.push(L('The app uses Supabase as its database: VibeGit keeps Supabase and does not run SQL on VibeGit. Remember to add the new domain to Supabase Auth → Redirect URLs.', 'App dùng Supabase làm CSDL: VibeGit giữ nguyên Supabase, không chạy SQL trên VibeGit. Nhớ thêm tên miền mới vào Supabase Auth → Redirect URLs.'));
  }
  const sbMissing = missingSupabaseEnv(det);
  if (sbMissing.length) det.warnings.push(supabaseEnvWarning(det, sbMissing));
  return det;
}

function printDetection(det) {
  console.log(L(`\n🔎 [vgit] Project detected: ${det.dir}`, `\n🔎 [vgit] Nhận diện dự án: ${det.dir}`));
  console.log(`  • Framework : ${det.label}${det.framework === 'next' ? ` (output: ${det.nextOutput || L('not set', 'chưa đặt')})` : ''}`);
  if (det.pkg) {
    console.log(`  • ${L('Package  ', 'Gói      ')} : ${det.pm}${det.hasNodeModules ? '' : L(' (node_modules not installed)', ' (chưa cài node_modules)')} • build: ${det.buildScript ? `"${det.buildScript}"` : L('(none)', '(không có)')}`);
  }
  console.log(`  • .env      : ${det.envFiles.length ? det.envFiles.join(', ') : L('(none)', '(không có)')}`);
  console.log(`  • ${L('Database ', 'CSDL     ')} : ${det.usage.vibedb ? 'VibeDB' : det.usage.supabase ? L('Supabase (kept as is)', 'Supabase (giữ nguyên)') : L('none detected', 'không phát hiện')}`);
  for (const w of det.warnings) console.log(`  ⚠️  ${w}`);
}

// ===========================================================================
// BÁO CÁO LỖI CHO AI (.vgit/last-error.md)
// ===========================================================================

const stripAnsi = (s) => String(s).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

const ERROR_HINTS = [
  [/Type error|error TS\d{4}/i, L('TypeScript error: fix the exact file:line reported above (Vercel would also fail on this unless ignoreBuildErrors is on).', 'Lỗi TypeScript: sửa đúng file:dòng được báo ở trên (Vercel cũng sẽ báo lỗi này nếu không bật ignoreBuildErrors).')],
  [/Module not found|Cannot find module|Can't resolve/i, L('Missing package or wrong import path: install the missing package (npm install <package>) or fix the path (Linux/VPS is case-sensitive).', 'Thiếu thư viện hoặc sai đường dẫn import: cài gói bị thiếu (npm install <gói>) hoặc sửa đường dẫn (Linux/VPS phân biệt hoa-thường).')],
  [/ESLint|eslint/i, L('ESLint errors break the build: fix the reported lines, or turn off lint during build (next.config: eslint.ignoreDuringBuilds = true).', 'Lỗi ESLint làm hỏng build: sửa các dòng được báo, hoặc tắt lint khi build (next.config: eslint.ignoreDuringBuilds = true).')],
  [/symlink/i, L('Windows blocks symlinks during the standalone build: turn on Developer Mode (Settings → For developers) or run the terminal as Administrator.', 'Windows chặn tạo symlink khi build standalone: bật Developer Mode (Settings → For developers) hoặc chạy terminal bằng quyền Administrator.')],
  [/EPERM|EBUSY|resource busy|Permission denied/i, L('A file is locked by another process (running app, editor, antivirus): close that process or retry in a few seconds.', 'File đang bị khóa bởi tiến trình khác (app đang chạy, editor, antivirus): đóng tiến trình đó hoặc thử lại sau vài giây.')],
  [/heap out of memory|ENOMEM/i, L('Out of memory during build: set $env:NODE_OPTIONS="--max-old-space-size=4096" and run again.', 'Hết bộ nhớ khi build: đặt $env:NODE_OPTIONS="--max-old-space-size=4096" rồi chạy lại.')],
  [/supabaseUrl is required|is not defined in process\.env|Missing (required )?env|environment variable/i, L('Missing environment variable at build time: add it to .env.local (NEXT_PUBLIC_/VITE_ variables must exist at build time).', 'Thiếu biến môi trường lúc build: thêm biến vào .env.local (biến NEXT_PUBLIC_/VITE_ phải có sẵn khi build).')],
  [/Error occurred prerendering page|Export encountered errors/i, L('A page failed to prerender during build (usually a DB/API call or missing env): fix the named page, or add `export const dynamic = "force-dynamic"` to it.', 'Trang bị lỗi khi render sẵn lúc build (thường do gọi DB/API hoặc thiếu env): sửa lỗi ở trang được nêu, hoặc thêm `export const dynamic = "force-dynamic"` cho trang đó.')],
  [/useSearchParams\(\) should be wrapped in a suspense boundary/i, L('Wrap the component that uses useSearchParams() in <Suspense>.', 'Bọc component dùng useSearchParams() trong <Suspense>.')],
  [/is not recognized as an internal or external command|command not found|ENOENT/i, L('Dependencies or a tool are missing: run npm install (or pnpm/yarn) in the project folder.', 'Chưa cài thư viện hoặc thiếu công cụ: chạy npm install (hoặc pnpm/yarn) trong thư mục dự án.')],
  [/ECONNREFUSED|fetch failed/i, L('Could not connect to the VibeGit API: check that the API is running and the API address (VGIT_API_URL / VIBEGIT_API_URL).', 'Không kết nối được tới VibeGit API: kiểm tra API đang chạy và địa chỉ API (VGIT_API_URL / VIBEGIT_API_URL).')],
];

function keyErrorLines(output) {
  const lines = stripAnsi(output).split(/\r?\n/);
  const picked = [];
  lines.forEach((l, i) => {
    if (/error|failed|cannot|not found|exception|⨯|✖/i.test(l) && !/^\s*$/.test(l)) {
      for (let k = Math.max(0, i - 1); k <= Math.min(lines.length - 1, i + 3); k++) {
        if (!picked.includes(k)) picked.push(k);
      }
    }
  });
  return picked.slice(0, 60).map((k) => lines[k]).join('\n');
}

/** Ghi .vgit/last-error.md (để AI đọc & sửa) rồi thoát với mã lỗi 1. */
function fail(step, summary, extra = {}) {
  const { output = '', command = '', det = null, hints = [], exitCode = null } = extra;
  const text = `${summary}\n${output}`;
  const autoHints = ERROR_HINTS.filter(([re]) => re.test(text)).map(([, h]) => h);
  const allHints = [...hints, ...autoHints];
  const tail = stripAnsi(output).split(/\r?\n/).slice(-200).join('\n');
  const key = output ? keyErrorLines(output) : '';
  const md = [
    L(`# VibeGit — failed at step: ${step}`, `# VibeGit — lỗi ở bước: ${step}`),
    '',
    L(`- Time: ${new Date().toISOString()}`, `- Thời gian: ${new Date().toISOString()}`),
    L(`- Folder: ${det?.dir ?? CWD}`, `- Thư mục: ${det?.dir ?? CWD}`),
    det ? `- Framework: ${det.label}${det.framework === 'next' ? ` (output: ${det.nextOutput || L('not set', 'chưa đặt')})` : ''} • ${L('Package', 'Gói')}: ${det.pm}` : null,
    command ? L(`- Command: \`${command}\``, `- Lệnh: \`${command}\``) : null,
    exitCode !== null ? L(`- Exit code: ${exitCode}`, `- Mã thoát: ${exitCode}`) : null,
    '',
    L('## Summary', '## Tóm tắt'),
    summary,
    '',
    key ? L(`## Key error lines\n\n\`\`\`\n${key}\n\`\`\`\n`, `## Các dòng lỗi chính\n\n\`\`\`\n${key}\n\`\`\`\n`) : null,
    allHints.length ? L(`## Suggested fixes\n\n${allHints.map((h) => `- ${h}`).join('\n')}\n`, `## Gợi ý sửa\n\n${allHints.map((h) => `- ${h}`).join('\n')}\n`) : null,
    tail ? L(`## Log tail (up to 200 lines)\n\n\`\`\`\n${tail}\n\`\`\`\n`, `## Log cuối (tối đa 200 dòng)\n\n\`\`\`\n${tail}\n\`\`\`\n`) : null,
    L('## After fixing', '## Sau khi sửa'),
    '',
    L(`Run again: \`${VGIT} deploy\` (or \`${VGIT} commit -m "..."\` then \`${VGIT} push\`).`, `Chạy lại: \`${VGIT} deploy\` (hoặc \`${VGIT} commit -m "..."\` rồi \`${VGIT} push\`).`),
    '',
  ]
    .filter((l) => l !== null)
    .join('\n');
  try {
    fs.mkdirSync(VGIT_DIR, { recursive: true });
    fs.writeFileSync(LAST_ERROR_FILE, md, 'utf8');
  } catch {
    // vẫn in lỗi ra màn hình
  }
  console.error(L(`\n⛔ [vgit] Failed at step "${step}": ${summary}`, `\n⛔ [vgit] Lỗi ở bước "${step}": ${summary}`));
  if (key) console.error(L(`\n--- Key error lines ---\n${key}\n-----------------------`, `\n--- Các dòng lỗi chính ---\n${key}\n--------------------------`));
  for (const h of allHints) console.error(`  💡 ${h}`);
  console.error(L(`\n📄 Full report for your AI: ${LAST_ERROR_FILE}`, `\n📄 Báo cáo đầy đủ cho AI: ${LAST_ERROR_FILE}`));
  console.error(L(`   (Ask your AI: "read .vgit/last-error.md, fix the error, then run ${VGIT} deploy again")\n`, `   (Nhờ AI: "đọc .vgit/last-error.md, sửa lỗi rồi chạy lại ${VGIT} deploy")\n`));
  abort();
}

/** Lỗi đã được in/ghi báo cáo: dừng lệnh, thoát mã 1 khi Node tự kết thúc (không gọi process.exit). */
class VgitAbort extends Error {}
function abort(message) {
  if (message) console.error(message);
  process.exitCode = 1;
  throw new VgitAbort(message || 'aborted');
}

/** Bắt lỗi ở mức lệnh: lỗi đã báo (VgitAbort) thì bỏ qua, lỗi lạ thì ghi báo cáo. */
function onTopError(step) {
  return (err) => {
    if (err instanceof VgitAbort) return;
    try {
      fail(step, err?.message ?? String(err), { output: err?.stack ?? '' });
    } catch {
      // đã in & ghi báo cáo
    }
  };
}

function clearLastError() {
  try {
    fs.unlinkSync(LAST_ERROR_FILE);
  } catch {
    // chưa có
  }
}


/** Lỗi `npm ci` do package-lock.json không khớp package.json (EUSAGE "in sync" / Missing … from lock file). */
function isNpmLockOutOfSync(output) {
  const o = String(output ?? '');
  return /npm (?:error|ERR!) code EUSAGE/.test(o) && /(in sync|from lock file|does not satisfy)/i.test(o);
}

/** Chạy lệnh shell, vừa in ra màn hình vừa giữ lại output (tối đa ~2MB) để ghi báo cáo lỗi. */
function runCommand(command, cwd) {
  return new Promise((resolve) => {
    let output = '';
    const keep = (chunk) => {
      output += chunk.toString();
      if (output.length > 2_000_000) output = output.slice(-1_500_000);
    };
    const child = spawn(command, { cwd, shell: true, env: { ...process.env, FORCE_COLOR: '0', CI: process.env.CI ?? '1' } });
    child.stdout.on('data', (c) => {
      process.stdout.write(c);
      keep(c);
    });
    child.stderr.on('data', (c) => {
      process.stderr.write(c);
      keep(c);
    });
    child.on('error', (err) => {
      keep(String(err?.message ?? err));
      resolve({ code: 1, output });
    });
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

// ===========================================================================
// TỰ CHUYỂN ĐỔI ĐỂ CHẠY TRÊN VIBEGIT
// ===========================================================================

/** Next.js cần output: 'standalone' để có server.js chạy trên VibeGit. Tự thêm (có sao lưu). */
function ensureNextStandalone(det) {
  if (det.nextOutput === 'standalone' || det.nextOutput === 'export') return;
  const dir = det.dir;
  if (!det.nextConfigFile) {
    const file = det.pkg?.type === 'module' ? 'next.config.js' : 'next.config.mjs';
    fs.writeFileSync(path.join(dir, file), `/** Tạo bởi vgit (VibeGit): build Next.js dạng standalone. */\nconst nextConfig = {\n  output: 'standalone',\n};\n\nexport default nextConfig;\n`, 'utf8');
    det.nextConfigFile = file;
    det.nextOutput = 'standalone';
    console.log(L(`🛠️  [vgit] Created ${file} with output: 'standalone'.`, `🛠️  [vgit] Đã tạo ${file} với output: 'standalone'.`));
    return;
  }
  const file = path.join(dir, det.nextConfigFile);
  const src = fs.readFileSync(file, 'utf8');
  if (/\boutput\s*:/.test(src)) {
    fail(L('prepare Next.js', 'chuẩn bị Next.js'), L(`${det.nextConfigFile} already sets "output" but not to 'standalone'.`, `${det.nextConfigFile} đã có "output" nhưng không phải 'standalone'.`), {
      det,
      hints: [L(`Edit ${det.nextConfigFile}: set output: 'standalone' (or 'export' if the app is fully static).`, `Sửa ${det.nextConfigFile}: đặt output: 'standalone' (hoặc 'export' nếu app hoàn toàn tĩnh).`)],
    });
  }
  const patterns = [
    /((?:const|let|var)\s+\w+(?:\s*:\s*[\w.<>]+)?\s*=\s*\{)/,
    /(module\.exports\s*=\s*\{)/,
    /(export\s+default\s*\{)/,
    /(export\s+default\s+\w+\(\s*\{)/,
    /(module\.exports\s*=\s*\w+\(\s*\{)/,
  ];
  const re = patterns.find((p) => p.test(src));
  if (!re) {
    fail(L('prepare Next.js', 'chuẩn bị Next.js'), L(`Could not add output: 'standalone' to ${det.nextConfigFile} automatically (unusual file structure).`, `Không tự thêm được output: 'standalone' vào ${det.nextConfigFile} (cấu trúc file lạ).`), {
      det,
      hints: [L(`Add it manually to the config object in ${det.nextConfigFile}: output: 'standalone',`, `Thêm thủ công vào object cấu hình trong ${det.nextConfigFile}: output: 'standalone',`)],
    });
  }
  const backupDir = path.join(VGIT_DIR, 'backup');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(backupDir, det.nextConfigFile), src, 'utf8');
  fs.writeFileSync(file, src.replace(re, `$1\n  output: 'standalone', // thêm bởi vgit: chạy Next.js trên VibeGit`), 'utf8');
  det.nextOutput = 'standalone';
  console.log(L(`🛠️  [vgit] Added output: 'standalone' to ${det.nextConfigFile} (original: .vgit/backup/${det.nextConfigFile}).`, `🛠️  [vgit] Đã thêm output: 'standalone' vào ${det.nextConfigFile} (bản gốc: .vgit/backup/${det.nextConfigFile}).`));
}

/**
 * Vite có `base: '/duong-dan-con/'` (dùng cho server cũ): trên VibeGit app chạy ở gốc tên miền
 * → build với --base=/ (không sửa vite.config) và đổi basename cứng của React Router thành
 * import.meta.env.BASE_URL (vẫn đúng với server cũ). Trả về tham số thêm cho lệnh build.
 */
function ensureViteRootBase(det) {
  const cfgName = ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cjs'].find((f) => fs.existsSync(path.join(det.dir, f)));
  if (!cfgName) return '';
  const m = fs.readFileSync(path.join(det.dir, cfgName), 'utf8').match(/\bbase\s*:\s*(['"`])([^'"`]*)\1/);
  const base = m?.[2] ?? '';
  if (!base || base === '/' || base.startsWith('.')) return '';
  const sub = base.replace(/^[a-z]+:\/\/[^/]+/i, '').replace(/\/+$/, ''); // "/tools/jokaso-pro"
  console.log(L(`🛠️  [vgit] ${cfgName} sets base '${base}' → building with --base=/ to run at the root of the VibeGit domain (${cfgName} is not modified).`, `🛠️  [vgit] ${cfgName} đặt base '${base}' → build với --base=/ để chạy ở gốc tên miền VibeGit (không sửa ${cfgName}).`));

  if (sub) {
    const esc = sub.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const jsxRe = new RegExp(`basename=(["'])${esc}/?\\1`, 'g');
    const objRe = new RegExp(`basename:\\s*(["'])${esc}/?\\1`, 'g');
    const leftovers = [];
    const walk = (d, depth) => {
      if (depth > 6) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(full, depth + 1);
          continue;
        }
        if (!/\.(jsx?|tsx?|vue|svelte)$/.test(e.name)) continue;
        const src = fs.readFileSync(full, 'utf8');
        if (!src.includes(sub)) continue;
        const next = src.replace(jsxRe, 'basename={import.meta.env.BASE_URL}').replace(objRe, 'basename: import.meta.env.BASE_URL');
        const rel = path.relative(det.dir, full).replace(/\\/g, '/');
        if (next !== src) {
          const backup = path.join(VGIT_DIR, 'backup', rel);
          fs.mkdirSync(path.dirname(backup), { recursive: true });
          fs.writeFileSync(backup, src, 'utf8');
          fs.writeFileSync(full, next, 'utf8');
          console.log(L(`🛠️  [vgit] ${rel}: basename "${sub}" → import.meta.env.BASE_URL (original: .vgit/backup/${rel}).`, `🛠️  [vgit] ${rel}: basename "${sub}" → import.meta.env.BASE_URL (bản gốc: .vgit/backup/${rel}).`));
        }
        if (next.includes(sub)) leftovers.push(rel);
      }
    };
    const srcDir = fs.existsSync(path.join(det.dir, 'src')) ? path.join(det.dir, 'src') : det.dir;
    walk(srcDir, 0);
    if (leftovers.length) {
      console.log(L(`⚠️  [vgit] Hard-coded path "${sub}" still found in: ${leftovers.slice(0, 5).join(', ')} — switch to import.meta.env.BASE_URL if links/images break.`, `⚠️  [vgit] Còn đường dẫn cứng "${sub}" trong: ${leftovers.slice(0, 5).join(', ')} — nên đổi sang import.meta.env.BASE_URL nếu link/ảnh bị lỗi.`));
    }
  }
  return det.pm === 'npm' ? ' -- --base=/' : ' --base=/';
}

/** Tìm thư mục build có index.html (ưu tiên danh sách của framework, rồi dò các thư mục thường gặp). */
function locateStaticOutput(det) {
  const base = det.dir;
  const tried = [];
  const check = (rel) => {
    tried.push(rel);
    return fs.existsSync(path.join(base, rel, 'index.html')) ? rel : '';
  };
  for (const rel of [...det.outputCandidates, 'dist', 'out', 'build', '.output/public', 'build/client', 'public', 'www']) {
    if (tried.includes(rel)) continue;
    const hit = check(rel);
    if (hit) return { rel: hit, tried };
  }
  // Angular: dist/<ten>/browser hoặc dist/<ten>
  const distDir = path.join(base, 'dist');
  if (fs.existsSync(distDir)) {
    for (const e of fs.readdirSync(distDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      for (const rel of [`dist/${e.name}/browser`, `dist/${e.name}`]) {
        const hit = check(rel);
        if (hit) return { rel: hit, tried };
      }
    }
  }
  return { rel: '', tried };
}

/** Chỉ cho phép mở URL http:// hoặc https:// hợp lệ, không chứa ký tự điều khiển / khoảng trắng (SEC-09). */
function isSafeHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.length > 2048) return false;
  if (/[\x00-\x1f\x7f\s]/.test(raw)) return false;
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/** Tự mở trình duyệt (bỏ qua khi chạy CI/SSH không có màn hình hoặc VGIT_NO_BROWSER=1). */
function openBrowser(url) {
  if (!url || process.env.CI || process.env.VGIT_NO_BROWSER) return false;
  if (!isSafeHttpUrl(url)) {
    console.warn(L(`⚠️  [vgit] Refused to open non-http(s) URL in browser.`, `⚠️  [vgit] Từ chối tự mở đường dẫn không phải http(s) trên trình duyệt.`));
    return false;
  }
  let cmd;
  let args;
  if (IS_WIN) [cmd, args] = ['rundll32', ['url.dll,FileProtocolHandler', url]];
  else if (process.platform === 'darwin') [cmd, args] = ['open', [url]];
  else {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false; // Linux không có giao diện (SSH/server)
    [cmd, args] = ['xdg-open', [url]];
  }
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {}); // không có xdg-open… → người dùng tự mở link đã in
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Bản vgit.cmd nhỏ đặt trong thư mục dự án: gọi vgit đã cài trên máy (~/.vibegit/bin). */
function ensureProjectShim(dir = CWD) {
  if (process.platform !== 'win32') return;
  const shim = path.join(dir, 'vgit.cmd');
  if (fs.existsSync(shim)) return;
  // Không ghi đè trong chính repo VibeGit (đã có vgit.cmd gốc)
  if (fs.existsSync(path.join(dir, 'scripts', 'vgit-cli.mjs'))) return;
  const api = DEFAULT_API.replace(/\/$/, '');
  const body = [
    '@echo off',
    'rem VibeGit CLI: goi vgit da cai tren may (%USERPROFILE%\\.vibegit\\bin). Co the commit hoac xoa file nay.',
    'if exist "%USERPROFILE%\\.vibegit\\bin\\vgit.cmd" (',
    '  call "%USERPROFILE%\\.vibegit\\bin\\vgit.cmd" %*',
    '  exit /b %errorlevel%',
    ')',
    'echo [VibeGit] May nay chua cai vgit. Mo PowerShell va chay:',
    `echo   irm ${api}/install.ps1 ^| iex`,
    'exit /b 1',
    '',
  ].join('\r\n');
  fs.writeFileSync(shim, body, 'utf8');
}

/** Tự khởi tạo .vgit/config.json khi chưa có (user = tài khoản đang đăng nhập, app = tên thư mục). */
function ensureConfig({ quiet = false, targetDir = '' } = {}) {
  if (fs.existsSync(CONFIG_FILE)) return readConfig();
  const creds = readGlobalCredentials();
  const slug = path.basename(CWD).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'my-app';
  const cfg = { ownerHandle: creds?.handle || 'me', projectSlug: slug, targetDir: targetDir || '.', apiUrl: DEFAULT_API };
  fs.mkdirSync(VGIT_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  fs.writeFileSync(path.join(VGIT_DIR, '.gitignore'), '*\n', 'utf8');
  ensureProjectShim();
  if (!quiet) console.log(L(`✓ [vgit] Initialized project @${cfg.ownerHandle}/${cfg.projectSlug} (.vgit/config.json). Rename the app: ${VGIT} init ${cfg.ownerHandle} <app-name>`, `✓ [vgit] Tự khởi tạo project @${cfg.ownerHandle}/${cfg.projectSlug} (.vgit/config.json). Đổi tên app: ${VGIT} init ${cfg.ownerHandle} <ten-app>`));
  return cfg;
}

async function cmdLogin(args) {
  let tokenArg = '';
  let emailArg = '';
  let passwordArg = '';
  let webMode = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--token' && args[i + 1]) {
      tokenArg = args[++i];
    } else if ((args[i] === '--email' || args[i] === '--user' || args[i] === '-u') && args[i + 1]) {
      emailArg = args[++i];
    } else if ((args[i] === '--password' || args[i] === '-p') && args[i + 1]) {
      passwordArg = args[++i];
    } else if (args[i] === '--web') {
      webMode = true;
    }
  }

  // 1. CI/CD Token Login (`vgit login --token vgit_ci_...`)
  if (tokenArg) {
    const meRes = await apiFetch(`${DEFAULT_API}/api/auth/me`, {
      headers: { Authorization: `Bearer ${tokenArg}` },
    });
    const meData = await meRes.json();
    if (!meRes.ok || !meData.authenticated || !meData.user) {
      console.error(L('⛔ The token is invalid or has been revoked.', '⛔ Token không hợp lệ hoặc đã bị thu hồi.'));
      process.exit(1);
    }
    saveGlobalCredentials({
      token: tokenArg,
      handle: meData.user.handle,
      email: meData.user.email,
      role: meData.user.role,
      mode: meData.mode || 'ci-token',
      loggedInAt: new Date().toISOString(),
    });
    console.log(L(`\n✓ Logged in to the CLI with a token as @${meData.user.handle} (${meData.user.email})`, `\n✓ Đã đăng nhập CMD bằng Token cho @${meData.user.handle} (${meData.user.email})`));
    console.log(L(`  • Session saved permanently at: ${CREDENTIALS_FILE}\n`, `  • Lưu phiên vĩnh viễn tại: ${CREDENTIALS_FILE}\n`));
    return;
  }

  // 2. Browser Device Flow (`vgit login --web`, giống `vercel login` / `gh auth login`)
  if (webMode) {
    const startRes = await apiFetch(`${DEFAULT_API}/api/auth/cli/device-start`, { method: 'POST' });
    const startData = await startRes.json();
    console.log(`\n🔐 [VibeGit CLI Login — Browser Device Flow]`);
    console.log(L(`  1. Open this link in your browser:\n     ${startData.verificationUrl}`, `  1. Mở đường dẫn sau trên trình duyệt:\n     ${startData.verificationUrl}`));
    openBrowser(startData.verificationUrl);
    console.log(L(`  2. Your confirmation code: ${startData.userCode}`, `  2. Mã xác nhận của bạn: ${startData.userCode}`));
    console.log(L(`  ⏳ Waiting for you to approve the CLI login in your browser...`, `  ⏳ Đang chờ bạn bấm "Cho phép CMD đăng nhập" trên trình duyệt...`));

    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      const pollRes = await apiFetch(`${DEFAULT_API}/api/auth/cli/device-poll?code=${encodeURIComponent(startData.userCode)}`);
      const pollData = await pollRes.json();
      if (pollData.status === 'approved' && pollData.token && pollData.user) {
        saveGlobalCredentials({
          token: pollData.token,
          handle: pollData.user.handle,
          email: pollData.user.email,
          role: pollData.user.role,
          mode: 'web-device',
          loggedInAt: new Date().toISOString(),
        });
        console.log(L(`\n✓ CLI login successful: @${pollData.user.handle} (${pollData.user.email})`, `\n✓ Đăng nhập CMD thành công: @${pollData.user.handle} (${pollData.user.email})`));
        console.log(L(`  • Session saved at: ${CREDENTIALS_FILE}\n`, `  • Đã duy trì phiên tại: ${CREDENTIALS_FILE}\n`));
        return;
      }
      if (pollData.status === 'expired') {
        console.error(L('\n⛔ The confirmation code has expired.', '\n⛔ Mã xác nhận đã hết hạn.'));
        process.exit(1);
      }
    }
    console.error(L('\n⛔ Timed out waiting for browser approval.', '\n⛔ Hết thời gian chờ xác nhận trên trình duyệt.'));
    process.exit(1);
  }

  // 3. Password Login (`vgit login` hoặc `vgit login -u hoangnam -p vibegit123`)
  let identifier = emailArg;
  let password = passwordArg;
  if (!identifier || !password) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (!identifier) identifier = (await rl.question(L('Username or email: ', 'Username hoặc Email: '))).trim();
    if (!password) password = (await rl.question(L('Password: ', 'Mật khẩu: '))).trim();
    rl.close();
  }

  const loginRes = await apiFetch(`${DEFAULT_API}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, password }),
  });
  const loginData = await loginRes.json();
  if (!loginRes.ok || !loginData.token || !loginData.user) {
    console.error(L('⛔ Login failed:', '⛔ Đăng nhập thất bại:'), loginData.error ?? loginRes.statusText);
    process.exit(1);
  }

  saveGlobalCredentials({
    token: loginData.token,
    handle: loginData.user.handle,
    email: loginData.user.email,
    role: loginData.user.role,
    mode: 'password',
    loggedInAt: new Date().toISOString(),
  });
  console.log(L(`\n✓ Login successful: @${loginData.user.handle} (${loginData.user.email})`, `\n✓ Đăng nhập thành công: @${loginData.user.handle} (${loginData.user.email})`));
  console.log(L(`  • Global login saved at: ${CREDENTIALS_FILE}\n`, `  • Duy trì đăng nhập toàn cục tại: ${CREDENTIALS_FILE}\n`));
}

async function cmdWhoami() {
  const creds = readGlobalCredentials();
  if (!creds?.token) {
    console.log(L('\nNot logged in. Run: vgit login (or vgit login --web)\n', '\nChưa đăng nhập. Hãy chạy: vgit login (hoặc vgit login --web)\n'));
    return;
  }
  const meRes = await apiFetch(`${DEFAULT_API}/api/auth/me`, {
    headers: { Authorization: `Bearer ${creds.token}` },
  });
  const meData = await meRes.json();
  if (meData.authenticated && meData.user) {
    console.log(L(`\n✓ Logged in as: @${meData.user.handle} (${meData.user.email}) [${meData.user.role}]`, `\n✓ Đang đăng nhập: @${meData.user.handle} (${meData.user.email}) [${meData.user.role}]`));
    console.log(`  • GitHub: ${meData.user.github ? '@' + meData.user.github.username : L('Not linked', 'Chưa nối')}`);
    console.log(`  • Google: ${meData.user.google ? meData.user.google.email : L('Not linked', 'Chưa nối')}`);
    console.log(`  • Credentials: ${CREDENTIALS_FILE}`);
    console.log(`  • API        : ${DEFAULT_API}`);
    const acc = await apiFetch(`${DEFAULT_API}/api/auth/access`, { headers: { Authorization: `Bearer ${creds.token}` } })
      .then((r) => r.json())
      .catch(() => null);
    if (acc?.termsAccepted === false) {
      console.log(L(`  ⚠️ You haven't accepted the Disclaimer yet -> deploys are blocked. Open: ${acc.legalUrl}`, `  ⚠️ Chưa đồng ý Tuyên bố miễn trừ trách nhiệm -> chưa deploy được. Mở: ${acc.legalUrl}`));
    }
  } else {
    console.log(L(`\nYour login session has expired. Run again: ${VGIT} login --web\n`, `\nPhiên đăng nhập đã hết hạn. Hãy chạy lại: ${VGIT} login --web\n`));
  }
  showProjectHere();
}

/** Nếu đang đứng trong một thư mục dự án: in nhận diện + bước tiếp theo. */
function showProjectHere() {
  const looksLikeProject = ['package.json', 'index.html'].some((f) => fs.existsSync(path.join(CWD, f))) || fs.existsSync(CONFIG_FILE);
  if (!looksLikeProject) {
    const subs = findSubProjects(CWD);
    if (subs.length) {
      console.log(L('\n📦 This folder contains web projects in subfolders:', '\n📦 Thư mục này chứa dự án web ở thư mục con:'));
      subs.forEach((s) => console.log(`  • ${s.rel}  (${s.det.label})`));
      console.log(subs.length === 1
        ? L(`\nNext step (picks the folder above automatically):\n  ${VGIT} deploy\n`, `\nBước tiếp theo (tự chọn thư mục trên):\n  ${VGIT} deploy\n`)
        : L(`\nNext step: run ${VGIT} deploy and pick a number, or specify it directly:\n  ${VGIT} deploy --dir "${subs[0].rel}"\n`, `\nBước tiếp theo: chạy ${VGIT} deploy rồi chọn số, hoặc chỉ định luôn:\n  ${VGIT} deploy --dir "${subs[0].rel}"\n`));
      return;
    }
    console.log(L(`\n(The current folder is not a web project. Go to your project folder and run ${VGIT} deploy)\n`, `\n(Thư mục hiện tại chưa phải dự án web. Di chuyển tới thư mục dự án rồi chạy ${VGIT} deploy)\n`));
    return;
  }
  const cfg = fs.existsSync(CONFIG_FILE) ? readConfig() : null;
  printDetection(detectProject(path.resolve(CWD, cfg?.targetDir || '.')));
  console.log(cfg ? `  • Project   : @${cfg.ownerHandle}/${cfg.projectSlug}` : L('  • Project   : not linked (the first deploy creates it from the folder name)', '  • Project   : chưa gắn (lần deploy đầu sẽ tự tạo theo tên thư mục)'));
  console.log(L(`\nNext step — build + package + upload with a single command:\n  ${VGIT} deploy\n`, `\nBước tiếp theo — build + đóng gói + tải lên chỉ bằng 1 lệnh:\n  ${VGIT} deploy\n`));
}

function cmdLogout() {
  if (fs.existsSync(CREDENTIALS_FILE)) {
    fs.unlinkSync(CREDENTIALS_FILE);
  }
  console.log(L('\n✓ Logged out and removed the saved session at ~/.vibegit/credentials.json\n', '\n✓ Đã đăng xuất và xóa phiên lưu tại ~/.vibegit/credentials.json\n'));
}

function readConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    // Luôn dùng API của máy (VGIT_API_URL / VIBEGIT_API_URL / `vgit install --api` / mặc định), KHÔNG dùng apiUrl
    // ghi trong .vgit/config.json của dự án: repo clone về có thể chứa .vgit/ trỏ tới máy chủ lạ → lệnh vgit gửi
    // token đăng nhập (Bearer) sang đó. Token thuộc về API của máy.
    cfg.apiUrl = DEFAULT_API;
    return cfg;
  }
  return {
    ownerHandle: readGlobalCredentials()?.handle || 'me',
    projectSlug: path.basename(CWD).toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'my-app',
    targetDir: '.',
    apiUrl: DEFAULT_API,
  };
}

async function cmdInit(args) {
  const enableCi = args.includes('--ci');
  const enableAi = args.includes('--ai');
  const positional = args.filter((a) => a !== '--ci' && a !== '--ai');
  const existing = fs.existsSync(CONFIG_FILE) ? readConfig() : null;
  const ownerHandle = (positional[0] || existing?.ownerHandle || readGlobalCredentials()?.handle || 'me').toLowerCase().replace(/^@/, '');
  const projectSlug = (positional[1] || existing?.projectSlug || 'my-vibe-app').toLowerCase().replace(/\.vgit$/i, '');
  const targetDir = positional[2] || existing?.targetDir || '.';

  fs.mkdirSync(VGIT_DIR, { recursive: true });
  const cfg = { ownerHandle, projectSlug, targetDir, apiUrl: DEFAULT_API };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  fs.writeFileSync(path.join(VGIT_DIR, '.gitignore'), '*\n', 'utf8');
  ensureProjectShim();
  console.log(L(`\n✓ Initialized the VibeGit workspace at .vgit/config.json`, `\n✓ Đã khởi tạo VibeGit workspace tại .vgit/config.json`));
  console.log(`  • User: @${ownerHandle}`);
  console.log(`  • App : ${projectSlug}`);
  console.log(`  • Dir : ${targetDir}`);

  if (enableAi) {
    await cmdAi([]);
  }

  if (enableCi) {
    const SAFE_CI_IDENT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
    const SAFE_CI_DIR = /^(?!-)(?!.*\.\.)[a-zA-Z0-9._/-]{1,120}$/;
    if (!SAFE_CI_IDENT.test(ownerHandle) || !SAFE_CI_IDENT.test(projectSlug) || !SAFE_CI_DIR.test(targetDir)) {
      console.error(
        L(
          '✖ Invalid ownerHandle, projectSlug, or targetDir for --ci workflow generation (only letters, digits, ".", "_", "-", and safe relative paths are allowed).',
          '✖ ownerHandle, projectSlug hoặc targetDir không hợp lệ để tạo workflow --ci (chỉ cho phép chữ, số, ".", "_", "-" và đường dẫn tương đối an toàn).',
        ),
      );
      process.exit(1);
    }
    const workflowDir = path.join(CWD, '.github', 'workflows');
    const workflowFile = path.join(workflowDir, 'vibegit-deploy.yml');
    fs.mkdirSync(workflowDir, { recursive: true });
    const yml = `name: Deploy Artifact to VibeGit (Zero-VPS-Build)

on:
  push:
    branches: [ main, master ]
  workflow_dispatch:

jobs:
  build-and-ship:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout source from GitHub
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: Install & Build on GitHub Runner (0% CPU VPS)
        run: |
          if [ -f package-lock.json ]; then npm ci || { echo "package-lock.json không khớp package.json -> chạy npm install"; npm install; }; elif [ -f package.json ]; then npm install; fi
          if [ -f package.json ] && node -e "const p=require('./package.json'); process.exit(p.scripts?.build ? 0 : 1)"; then npm run build; fi

      - name: Ship Pre-built Artifact + SQL to VibeGit
        env:
          VIBEGIT_TOKEN: \${{ secrets.VIBEGIT_TOKEN }}
          VIBEGIT_API_URL: \${{ secrets.VIBEGIT_API_URL || '${DEFAULT_API}' }}
          VIBEGIT_OWNER: '${ownerHandle}'
          VIBEGIT_PROJECT: '${projectSlug}'
          VIBEGIT_DIR: '${targetDir}'
          COMMIT_MSG: \${{ github.event.head_commit.message || 'GitHub Actions artifact deploy' }}
        run: |
          node scripts/vgit-cli.mjs login --token "$VIBEGIT_TOKEN"
          node scripts/vgit-cli.mjs init "$VIBEGIT_OWNER" "$VIBEGIT_PROJECT" "$VIBEGIT_DIR"
          node scripts/vgit-cli.mjs commit -m "$COMMIT_MSG"
          node scripts/vgit-cli.mjs push
`;
    fs.writeFileSync(workflowFile, yml, 'utf8');
    console.log(L(`  • CI  : Created .github/workflows/vibegit-deploy.yml`, `  • CI  : Đã tạo .github/workflows/vibegit-deploy.yml`));
    console.log(L(`          (Add the VIBEGIT_TOKEN secret to your GitHub repo to deploy automatically on git push)`, `          (Thêm secret VIBEGIT_TOKEN trên GitHub Repo để tự động deploy khi git push)`));
  }

  console.log(L(`\nNext step:\n  ${VGIT} deploy        (= build + package + upload)\n`, `\nBước tiếp theo:\n  ${VGIT} deploy        (= build + đóng gói + tải lên)\n`));
}

function autoGenerateSqlFromProject(baseTarget, entries) {
  const discovered = new Map(); // tableName -> Set<columnName>
  const scanFiles = [...entries];
  if (fs.existsSync(baseTarget)) {
    collectFiles(baseTarget, baseTarget, scanFiles, { sourceOnly: true });
  }

  for (const f of scanFiles) {
    if (/\.(html|js|jsx|ts|tsx|mjs)$/i.test(f.name)) {
      const txt = f.buffer.toString('utf8');
      const fromMatches = txt.matchAll(/VibeDB\.from\(\s*['"`]([a-zA-Z0-9_]+)['"`]\s*\)/g);
      for (const m of fromMatches) {
        const tbl = m[1];
        if (!discovered.has(tbl)) discovered.set(tbl, new Set(['name', 'payload', 'created_at']));
      }
      const insertMatches = txt.matchAll(/VibeDB\.from\(\s*['"`]([a-zA-Z0-9_]+)['"`]\s*\)\.insert\(\s*\{([^}]+)\}/g);
      for (const m of insertMatches) {
        const tbl = m[1];
        const colSet = discovered.get(tbl) || new Set();
        const keys = m[2].matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g);
        for (const k of keys) {
          if (k[1] && k[1] !== 'id') colSet.add(k[1]);
        }
        discovered.set(tbl, colSet);
      }
    } else if (f.name.toLowerCase().endsWith('schema.prisma')) {
      const txt = f.buffer.toString('utf8');
      const models = txt.matchAll(/model\s+([A-Za-z0-9_]+)\s*\{([\s\S]*?)\}/g);
      for (const mod of models) {
        const tbl = mod[1].toLowerCase() + 's';
        const colSet = new Set();
        for (const line of mod[2].split(/\r?\n/)) {
          const field = line.trim().match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s+(String|Int|Float|Boolean|DateTime)/);
          if (field && field[1] !== 'id') colSet.add(field[1]);
        }
        discovered.set(tbl, colSet);
      }
    }
  }

  if (discovered.size === 0) {
    discovered.set('app_records', new Set(['title', 'data_json', 'created_at']));
  }

  const sqlLines = [
    `-- Auto-generated by vgit commit (Build + SQL Packaging)`,
    `-- Generated at ${new Date().toISOString()}`,
    '',
  ];
  for (const [tbl, cols] of discovered.entries()) {
    // Cú pháp chạy được trên cả PostgreSQL (Supabase) lẫn SQLite; VibeDB dùng id dạng chuỗi
    const colDefs = ['  id TEXT PRIMARY KEY'];
    for (const c of cols) {
      colDefs.push(`  ${c} TEXT`);
    }
    sqlLines.push(`CREATE TABLE IF NOT EXISTS ${tbl} (\n${colDefs.join(',\n')}\n);`, '');
  }

  const sqlContent = sqlLines.join('\n');
  const outPath = path.join(baseTarget, 'vibegit_auto_schema.sql');
  fs.writeFileSync(outPath, sqlContent, 'utf8');
  return {
    name: 'vibegit_auto_schema.sql',
    buffer: Buffer.from(sqlContent, 'utf8'),
    tables: Array.from(discovered.keys()),
  };
}

const AI_BLOCK_BEGIN = '<!-- vibegit:begin -->';
const AI_BLOCK_END = '<!-- vibegit:end -->';

/** Chèn/cập nhật khối VibeGit (giữa 2 dấu mốc) trong file hướng dẫn của agent, giữ nguyên nội dung khác. */
function upsertAiBlock(file, block) {
  const full = `${AI_BLOCK_BEGIN}\n${block.trim()}\n${AI_BLOCK_END}`;
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const i = old.indexOf(AI_BLOCK_BEGIN);
  const j = old.indexOf(AI_BLOCK_END);
  const next = i >= 0 && j > i
    ? old.slice(0, i) + full + old.slice(j + AI_BLOCK_END.length)
    : (old.trim() ? `${old.replace(/\s*$/, '')}\n\n` : '') + `${full}\n`;
  if (next !== old) fs.writeFileSync(file, next, 'utf8');
  return old ? (next !== old ? L('updated', 'cập nhật') : L('unchanged', 'giữ nguyên')) : L('created', 'tạo mới');
}

/**
 * vgit ai — ghi hướng dẫn chuẩn VibeGit cho AI agent vào dự án:
 *  • VIBEGIT.md (bản mới nhất từ API /vibegit.md)
 *  • AGENTS.md (Codex, Cursor, Antigravity, Windsurf…) + CLAUDE.md (Claude Code): khối ngắn trỏ tới VIBEGIT.md
 */
/** Ghi VIBEGIT.md + khối trỏ tới nó trong AGENTS.md / CLAUDE.md vào dir. Không tải được hướng dẫn → false. */
async function writeAiGuide(dir, apiUrl = DEFAULT_API.replace(/\/$/, '')) {
  let guide = '';
  try {
    const r = await apiFetch(`${apiUrl}/vibegit.md`, { signal: AbortSignal.timeout(15000) });
    if (r.ok) guide = await r.text();
  } catch {
    // dùng bản đi kèm CLI bên dưới
  }
  if (!guide) {
    const local = path.resolve(path.dirname(SELF_PATH), '../docs/agent/VIBEGIT.md');
    if (fs.existsSync(local)) guide = fs.readFileSync(local, 'utf8');
  }
  if (!guide || !/VibeGit/.test(guide)) return false;
  fs.writeFileSync(path.join(dir, 'VIBEGIT.md'), guide, 'utf8');
  const pointer = [
    '## Deploy lên VibeGit',
    '',
    'App này được deploy lên **VibeGit** (vigebit.com). Trước khi viết/sửa code, cấu trúc dữ liệu hay deploy, đọc và làm theo **[VIBEGIT.md](./VIBEGIT.md)**',
    '(chuẩn code theo framework, CSDL `window.VibeDB` + file `.sql`, `.env`/secret, chuyển từ Vercel/Supabase, xử lý lỗi).',
    '',
    '- Deploy: `vgit deploy` (Windows: `.\\vgit.cmd deploy`) → phải thấy `🟢 RUNNING`.',
    '- Lỗi: đọc `.vgit/last-error.md`, sửa, chạy lại `vgit deploy`.',
    '- Không viết cứng API key: `vgit vault scan` chạy trước mỗi deploy; bị chặn vì key viết cứng → `vgit vault fix --dry-run` rồi `vgit vault fix --yes` (đưa key lên .vault).',
    '- Agent có MCP: `vgit mcp install` → dùng tool `vibegit_deploy`, `vibegit_logs`, `vibegit_resources`… thay cho lệnh terminal.',
    '- App đang chạy trên Vercel + Supabase: hỏi người dùng chọn giữ Supabase hay chuyển cả hai (VIBEGIT.md mục 2.1).',
  ].join('\n');
  const agents = upsertAiBlock(path.join(dir, 'AGENTS.md'), pointer);
  // Claude Code nạp file được tham chiếu bằng @đường-dẫn trong CLAUDE.md
  const claude = upsertAiBlock(path.join(dir, 'CLAUDE.md'), `${pointer}\n\n@VIBEGIT.md`);
  return { agents, claude };
}

async function cmdAi() {
  const apiUrl = (fs.existsSync(CONFIG_FILE) ? readConfig().apiUrl || DEFAULT_API : DEFAULT_API).replace(/\/$/, '');
  const res = await writeAiGuide(CWD, apiUrl);
  if (!res) abort(L(`⛔ Could not download the guide from ${apiUrl}/vibegit.md. Check your network and run again: vgit ai`, `⛔ Không tải được hướng dẫn từ ${apiUrl}/vibegit.md. Kiểm tra mạng rồi chạy lại: vgit ai`));
  const { agents, claude } = res;
  console.log(L(`\n🤖 [vgit ai] Wrote the guide for AI agents:`, `\n🤖 [vgit ai] Đã ghi hướng dẫn cho AI agent:`));
  console.log(L(`  • VIBEGIT.md  — full guide (latest version from ${apiUrl}/vibegit.md)`, `  • VIBEGIT.md  — hướng dẫn đầy đủ (bản mới nhất từ ${apiUrl}/vibegit.md)`));
  console.log(`  • AGENTS.md   — ${agents} (Codex, Cursor, Antigravity, Windsurf…)`);
  console.log(`  • CLAUDE.md   — ${claude} (Claude Code)`);
  console.log(L(`\nAsk your AI: "read VIBEGIT.md, then deploy this app to VibeGit".\n`, `\nNhờ AI: "đọc VIBEGIT.md rồi deploy app này lên VibeGit".\n`));
}

async function cmdCommit(args, opts = {}) {
  let message = 'Update pre-built artifact';
  let runBuild = true;
  let forceSql = false;
  // --no-sql: app tự quản CSDL riêng (vd Supabase của chính app) -> không đóng gói, không chạy SQL trên VibeGit
  let noSql = false;
  let withSql = false;
  let skipInstall = false;
  let overrideDir = '';
  let buildDurationMs = 0;

  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '-m' || args[i] === '--message') && args[i + 1]) {
      message = args[i + 1];
      i++;
    } else if (args[i] === '--build') {
      runBuild = true;
    } else if (args[i] === '--no-build') {
      runBuild = false;
    } else if (args[i] === '--no-sql') {
      noSql = true;
    } else if (args[i] === '--with-sql') {
      withSql = true;
    } else if (args[i] === '--no-install') {
      skipInstall = true;
    } else if (args[i] === '--force-sql') {
      forceSql = true;
    } else if (args[i] === '--dir' && args[i + 1]) {
      overrideDir = args[i + 1];
      i++;
    }
  }
  const skipSecretScan = args.includes('--skip-secret-scan');

  const existingCfg = fs.existsSync(CONFIG_FILE) ? readConfig() : null;
  let baseTarget = path.resolve(CWD, overrideDir || existingCfg?.targetDir || '.');
  let det = detectProject(baseTarget);

  // Monorepo (client/, next-app/, ...): tự chọn hoặc hỏi thư mục con, lưu lại cho lần sau
  if (det.framework === 'unknown' && !overrideDir) {
    const picked = await pickSubProject(findSubProjects(baseTarget));
    if (picked) {
      overrideDir = path.relative(CWD, path.join(baseTarget, picked)).replace(/\\/g, '/');
      baseTarget = path.resolve(CWD, overrideDir);
      det = detectProject(baseTarget);
    }
  }
  printDetection(det);
  // Vault Guard: chặn API key viết cứng trong mã nguồn trước khi build (gợi ý sửa bằng vgit vault fix)
  secretScanGate(baseTarget, { det, skip: skipSecretScan });

  // App dùng Supabase (không dùng VibeDB): CSDL vẫn ở Supabase -> mặc định không chạy SQL trên VibeGit
  if (!noSql && !withSql && det.usage.supabase && !det.usage.vibedb) {
    noSql = true;
    console.log(L('ℹ️  [vgit] The app uses Supabase → --no-sql turned on automatically (add --with-sql to run .sql files on VibeGit).', 'ℹ️  [vgit] App dùng Supabase → tự bật --no-sql (thêm --with-sql nếu muốn chạy file .sql trên VibeGit).'));
  }

  if (det.framework === 'node-server') {
    fail(L('detect', 'nhận diện'), L('This is a hand-written Node server (Express/Fastify/...) — VibeGit currently runs Next.js (standalone) and static sites (Vite/React/Vue/HTML...).', 'Đây là server Node tự viết (Express/Fastify/...) — VibeGit hiện chạy được Next.js (standalone) và web tĩnh (Vite/React/Vue/HTML...).'), {
      det,
      hints: [
        L('If it has a web UI: build it to a static folder (dist/) and call APIs via window.VibeDB / VibeDB.proxy.', 'Nếu có giao diện web: build ra thư mục tĩnh (dist/) và gọi API qua window.VibeDB / VibeDB.proxy.'),
        L('Or move the API part to Next.js (app/api/*) and deploy again.', 'Hoặc chuyển phần API sang Next.js (app/api/*) rồi deploy lại.'),
      ],
    });
  }
  if (det.framework === 'unknown') {
    const subs = findSubProjects(baseTarget);
    const htmlFiles = fs.readdirSync(baseTarget).filter((f) => /\.html?$/i.test(f));
    const summary = subs.length > 1
      ? L('This folder contains several web projects — pick one with --dir (the choice is remembered for later deploys).', 'Thư mục này chứa nhiều dự án web — chọn 1 dự án bằng --dir (lựa chọn được nhớ cho các lần deploy sau).')
      : L('Could not recognize the project type: no package.json and no index.html in this folder.', 'Không nhận ra loại dự án: không có package.json và không thấy index.html ở thư mục này.');
    fail(L('detect', 'nhận diện'), summary, {
      det,
      hints: [
        ...subs.map((s) => L(`${s.det.label} in "${s.rel}": run ${VGIT} deploy --dir "${s.rel}"`, `${s.det.label} trong "${s.rel}": chạy ${VGIT} deploy --dir "${s.rel}"`)),
        ...(htmlFiles.length ? [L(`Found HTML files (${htmlFiles.slice(0, 3).join(', ')}): rename the main page to index.html.`, `Có file HTML (${htmlFiles.slice(0, 3).join(', ')}): đổi tên file trang chính thành index.html.`)] : []),
        L('Run the command in the project root folder (where package.json or index.html is).', 'Chạy lệnh trong đúng thư mục gốc của dự án (nơi có package.json hoặc index.html).'),
      ],
    });
  }

  // Nhận diện xong mới gắn project (tự tạo .vgit/config.json lần đầu)
  const cfg = ensureConfig({ targetDir: overrideDir });
  if (overrideDir && cfg.targetDir !== overrideDir) {
    cfg.targetDir = overrideDir;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
    console.log(L(`✓ [vgit] Remembered project folder "${overrideDir}" — next time just run ${VGIT} deploy`, `✓ [vgit] Đã nhớ thư mục dự án "${overrideDir}" — lần sau chỉ cần ${VGIT} deploy`));
  }

  // Chuyển đổi cấu hình cần thiết để chạy trên VibeGit
  if (det.framework === 'next') ensureNextStandalone(det);
  const buildExtra = det.framework === 'vite' && runBuild ? ensureViteRootBase(det) : '';

  // Cài thư viện nếu chưa có
  if (det.pkg && runBuild && !skipInstall && !det.hasNodeModules) {
    const installCmd = det.pm === 'npm' ? (fs.existsSync(path.join(baseTarget, 'package-lock.json')) ? 'npm ci' : 'npm install') : `${det.pm} install`;
    console.log(L(`\n📦 [vgit] No node_modules → running '${installCmd}'...`, `\n📦 [vgit] Chưa có node_modules → chạy '${installCmd}'...`));
    let usedCmd = installCmd;
    let r = await runCommand(installCmd, baseTarget);
    // package-lock.json lệch với package.json (thường do AI sửa package.json mà không cập nhật lock):
    // `npm ci` từ chối cài -> tự chạy `npm install` để vẫn build được (lock trên GitHub không bị sửa).
    if (r.code !== 0 && installCmd === 'npm ci' && isNpmLockOutOfSync(r.output)) {
      console.log(L("\n⚠️  [vgit] package-lock.json is out of sync with package.json → switching to 'npm install'.", "\n⚠️  [vgit] package-lock.json không khớp package.json → chuyển sang 'npm install'."));
      console.log(L("   Run 'npm install' locally and commit package-lock.json so later installs are faster and more reliable.", "   Nên chạy 'npm install' ở máy rồi commit package-lock.json để lần sau cài nhanh và ổn định hơn."));
      usedCmd = 'npm install';
      r = await runCommand(usedCmd, baseTarget);
    }
    if (r.code !== 0) fail(L('install dependencies', 'cài thư viện'), L(`'${usedCmd}' failed (code ${r.code}).`, `'${usedCmd}' thất bại (mã ${r.code}).`), { det, command: usedCmd, output: r.output, exitCode: r.code });
    det.hasNodeModules = true;
  }

  // Build trên máy
  if (runBuild && det.buildScript) {
    const buildCmd = `${det.pm} run build${buildExtra}`;
    console.log(L(`\n⚙️  [vgit] Building locally: '${buildCmd}' (${baseTarget})...`, `\n⚙️  [vgit] Đang build trên máy: '${buildCmd}' (${baseTarget})...`));
    const buildStarted = Date.now();
    const r = await runCommand(buildCmd, baseTarget);
    buildDurationMs = Date.now() - buildStarted;
    if (r.code !== 0) {
      fail('build', L(`'${buildCmd}' failed (code ${r.code}). Fix the errors in the code and run again.`, `'${buildCmd}' thất bại (mã ${r.code}). Sửa lỗi trong code rồi chạy lại.`), { det, command: buildCmd, output: r.output, exitCode: r.code });
    }
  }

  // Tìm thư mục build: Next.js standalone (.next/standalone/server.js) hoặc web tĩnh có index.html
  let packRoot = baseTarget;
  let detectedBuildFolder = '.';
  const nextStandaloneDir = path.join(baseTarget, '.next', 'standalone');
  if (det.framework === 'next' && det.nextOutput !== 'export') {
    if (!fs.existsSync(path.join(nextStandaloneDir, 'server.js'))) {
      const nested = fs.existsSync(nextStandaloneDir)
        ? fs.readdirSync(nextStandaloneDir, { recursive: true }).find((f) => /(^|[\\/])server\.js$/.test(String(f)) && !String(f).includes('node_modules'))
        : '';
      fail(L('package Next.js', 'đóng gói Next.js'), nested
        ? L(`No .next/standalone/server.js at the root (found at ${nested}) — the project is inside a monorepo.`, `Không có .next/standalone/server.js ở gốc (thấy ở ${nested}) — dự án nằm trong monorepo.`)
        : L('Build finished but there is no .next/standalone/server.js.', 'Build xong nhưng không có .next/standalone/server.js.'), {
        det,
        hints: nested
          ? [L('Set outputFileTracingRoot: __dirname (or path.join(__dirname)) in next.config so server.js sits at the root of .next/standalone.', "Đặt outputFileTracingRoot: __dirname (hoặc path.join(__dirname)) trong next.config để server.js nằm ở gốc .next/standalone.")]
          : [L("Check that next.config has output: 'standalone' and run again (without --no-build).", "Kiểm tra next.config có output: 'standalone' và chạy lại (không dùng --no-build).")],
      });
    }
    packRoot = nextStandaloneDir;
    detectedBuildFolder = '.next/standalone';
  } else if (det.framework === 'static' && !det.buildScript) {
    packRoot = path.join(baseTarget, det.staticRoot || '.');
    detectedBuildFolder = det.staticRoot || '.';
  } else {
    const { rel, tried } = locateStaticOutput(det);
    if (!rel) {
      fail(L('find build folder', 'tìm thư mục build'), L(`No build folder with index.html found (tried: ${tried.join(', ')}).`, `Không tìm thấy thư mục build có index.html (đã thử: ${tried.join(', ')}).`), {
        det,
        hints: [
          det.buildScript ? L('Check that the build script really outputs a static site (e.g. vite build → dist/).', 'Kiểm tra script build có thực sự xuất ra web tĩnh (vd: vite build → dist/).') : L('The project has no "build" script in package.json.', 'Dự án không có script "build" trong package.json.'),
          ...det.warnings,
        ],
      });
    }
    packRoot = path.join(baseTarget, rel);
    detectedBuildFolder = rel;
  }
  console.log(L(`\n📁 [vgit] Package folder: ${detectedBuildFolder}`, `\n📁 [vgit] Thư mục đóng gói: ${detectedBuildFolder}`));

  const entries = [];
  collectFiles(packRoot, packRoot, entries, { includeNodeModules: detectedBuildFolder === '.next/standalone' });

  // If Next.js standalone, also include .next/static & public/ if present
  if (detectedBuildFolder === '.next/standalone') {
    const nextStatic = path.join(baseTarget, '.next', 'static');
    if (fs.existsSync(nextStatic)) {
      const staticEntries = [];
      collectFiles(nextStatic, nextStatic, staticEntries);
      for (const s of staticEntries) {
        entries.push({ ...s, name: `.next/static/${s.name}` });
      }
    }
    const pubDir = path.join(baseTarget, 'public');
    if (fs.existsSync(pubDir)) {
      const pubEntries = [];
      collectFiles(pubDir, pubDir, pubEntries);
      for (const p of pubEntries) {
        entries.push({ ...p, name: `public/${p.name}` });
      }
    }
    // Windows -> Linux standalone safety for pdfkit (@react-pdf/renderer):
    // ensure pdfkit/package.json + standard-fonts are included if pdfkit is traced, and warn if bundled into chunks.
    const rootPdfkit = path.join(baseTarget, 'node_modules', 'pdfkit');
    const standalonePdfkit = path.join(packRoot, 'node_modules', 'pdfkit');
    if (fs.existsSync(rootPdfkit)) {
      if (fs.existsSync(standalonePdfkit)) {
        for (const relSub of ['package.json', path.join('js', 'standard-fonts'), path.join('js', 'data')]) {
          const srcSub = path.join(rootPdfkit, relSub);
          if (!fs.existsSync(srcSub)) continue;
          const st = fs.statSync(srcSub);
          if (st.isFile()) {
            const entryName = `node_modules/pdfkit/${relSub.replace(/\\/g, '/')}`;
            if (!entries.some((e) => e.name === entryName)) entries.push({ fullPath: srcSub, name: entryName });
          } else if (st.isDirectory()) {
            const subEntries = [];
            collectFiles(srcSub, srcSub, subEntries);
            for (const se of subEntries) {
              const entryName = `node_modules/pdfkit/${relSub.replace(/\\/g, '/')}/${se.name}`;
              if (!entries.some((e) => e.name === entryName)) entries.push({ ...se, name: entryName });
            }
          }
        }
      } else if (IS_WIN) {
        console.log(
          L(
            `⚠️  [vgit] Detected pdfkit/@react-pdf/renderer not externalized in .next/standalone — add serverExternalPackages: ['pdfkit', '@react-pdf/renderer'] to next.config to avoid '#standard-fonts/Helvetica' errors on Linux.`,
            `⚠️  [vgit] Phát hiện pdfkit/@react-pdf/renderer chưa được externalize trong .next/standalone — nên thêm serverExternalPackages: ['pdfkit', '@react-pdf/renderer'] vào next.config để tránh lỗi '#standard-fonts/Helvetica' trên Linux.`,
          ),
        );
      }
    }
  }

  // Also ensure any .sql files in baseTarget are included even if packRoot was dist/ or .next/standalone
  if (packRoot !== baseTarget) {
    const allRootFiles = [];
    collectFiles(baseTarget, baseTarget, allRootFiles, { sourceOnly: true });
    for (const f of allRootFiles) {
      if (f.name.toLowerCase().endsWith('.sql') && !entries.some((e) => e.name === f.name)) {
        entries.push(f);
      }
    }
  }

  // Migration của Supabase CLI (supabase/...) viết cho project Supabase riêng của app (auth.users, RLS...),
  // không được chạy trên CSDL của VibeGit.
  const supabaseSql = entries.filter((e) => /^supabase\/.*\.sql$/i.test(e.name));
  if (supabaseSql.length > 0) {
    console.log(L(`ℹ️  [vgit commit] Skipping ${supabaseSql.length} SQL file(s) in supabase/ (migrations for the app's own Supabase).`, `ℹ️  [vgit commit] Bỏ qua ${supabaseSql.length} file SQL trong supabase/ (migration cho Supabase riêng của app).`));
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const isSql = entries[i].name.toLowerCase().endsWith('.sql');
    if (isSql && (noSql || /^supabase\//i.test(entries[i].name))) entries.splice(i, 1);
  }
  if (noSql) console.log(L('ℹ️  [vgit commit] --no-sql: SQL is not packaged or run on VibeGit.', 'ℹ️  [vgit commit] --no-sql: không đóng gói và không chạy SQL trên VibeGit.'));

  if (skippedBuildCache.size > 0) {
    console.log(L(`🧹 [vgit commit] Skipping build cache (not needed at runtime): ${[...skippedBuildCache].join(', ')}`, `🧹 [vgit commit] Bỏ qua cache build (app chạy không cần): ${[...skippedBuildCache].join(', ')}`));
  }
  if (skippedSecretFiles.size > 0) {
    console.log(L(`🔒 [Secret Guard] Not packaging ${skippedSecretFiles.size} secret file(s): ${[...skippedSecretFiles].join(', ')}`, `🔒 [Secret Guard] Không đóng gói ${skippedSecretFiles.size} file bí mật: ${[...skippedSecretFiles].join(', ')}`));
    console.log(L(`   Values are uploaded to the Vault (encrypted) when you run ${VGIT} deploy, or: ${VGIT} env push ${[...skippedSecretFiles][0]}`, `   Giá trị được nạp lên Vault (mã hóa) khi chạy ${VGIT} deploy, hoặc: ${VGIT} env push ${[...skippedSecretFiles][0]}`));
  }

  if (entries.length === 0) {
    fail(L('package', 'đóng gói'), L(`No files to package in: ${packRoot}`, `Không tìm thấy file nào để đóng gói trong: ${packRoot}`), { det });
  }

  const hasEntrypoint = entries.some((e) => e.name.toLowerCase() === 'index.html' || e.name.toLowerCase() === 'server.js');
  if (!hasEntrypoint) {
    fail(L('package', 'đóng gói'), L(`Missing 'index.html' or 'server.js' in the build folder (${detectedBuildFolder}).`, `Thiếu 'index.html' hoặc 'server.js' trong thư mục build (${detectedBuildFolder}).`), {
      det,
      hints: [L('Check that the build config (dist/out/build/.next/standalone) produces index.html or server.js.', 'Kiểm tra cấu hình build (dist/out/build/.next/standalone) có tạo ra index.html hoặc server.js.')],
    });
  }

  // Auto-generate SQL file if missing so every vgit commit always outputs Build + SQL ready for vgit push
  let sqlEntries = entries.filter((e) => e.name.toLowerCase().endsWith('.sql'));
  // Chỉ tự sinh SQL khi code thực sự dùng window.VibeDB (không tạo bảng rác cho app không dùng CSDL)
  if (sqlEntries.length === 0 && !noSql && det.usage.vibedb) {
    const generatedSql = autoGenerateSqlFromProject(baseTarget, entries);
    entries.push({ name: generatedSql.name, buffer: generatedSql.buffer });
    sqlEntries = [entries[entries.length - 1]];
    console.log(L(`🗄️  [vgit commit] No .sql file → auto-generated '${generatedSql.name}' (${generatedSql.tables.join(', ')})`, `🗄️  [vgit commit] Chưa có file .sql → Tự động tạo '${generatedSql.name}' (${generatedSql.tables.join(', ')})`));
  }

  // Validate SQL files before packing (including Destructive SQL Guard)
  const detectedTables = [];
  for (const sqlFile of sqlEntries) {
    const sqlText = sqlFile.buffer.toString('utf8').trim();
    if (!sqlText) {
      fail(L('check SQL', 'kiểm tra SQL'), L(`SQL file "${sqlFile.name}" is empty.`, `File SQL "${sqlFile.name}" đang bị rỗng.`), { det, hints: [L('Delete the empty file or add a CREATE TABLE IF NOT EXISTS ... statement', 'Xóa file rỗng hoặc thêm câu lệnh CREATE TABLE IF NOT EXISTS ...')] });
    }
    if (!forceSql && /\b(DROP\s+TABLE|TRUNCATE\s+TABLE)\b/i.test(sqlText)) {
      fail(L('check SQL', 'kiểm tra SQL'), L(`File "${sqlFile.name}" contains DROP TABLE / TRUNCATE TABLE, which can destroy real data.`, `File "${sqlFile.name}" chứa DROP TABLE / TRUNCATE TABLE có thể làm mất dữ liệu thật.`), {
        det,
        hints: [L('Remove DROP/TRUNCATE (use CREATE TABLE IF NOT EXISTS / ALTER TABLE ADD COLUMN).', 'Bỏ DROP/TRUNCATE (dùng CREATE TABLE IF NOT EXISTS / ALTER TABLE ADD COLUMN).'), L('If you really want to run it: add the --force-sql flag.', 'Nếu thực sự muốn chạy: thêm cờ --force-sql.')],
      });
    }
    const tableMatches = sqlText.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([a-zA-Z0-9_]+)[`"']?/gi);
    for (const m of tableMatches) {
      if (m[1] && !detectedTables.includes(m[1])) detectedTables.push(m[1]);
    }
  }

  // Local Secret Guard before packing
  for (const f of entries) {
    if (/\.(html|js|ts|tsx|json|env)$/i.test(f.name)) {
      const txt = f.buffer.toString('utf8');
      if (/sk-(?:proj|live)-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{25,}/.test(txt)) {
        fail(L('secret scan', 'quét bí mật'), L(`Found a secret API key in build file "${f.name}" — it would be publicly exposed, so the build was blocked.`, `Phát hiện API key bí mật nằm trong file build "${f.name}" — sẽ bị lộ công khai nên đã chặn.`), {
          det,
          hints: [
            L('Find the key in the source (sk-..., AIza...) and move it to an environment variable without the NEXT_PUBLIC_/VITE_ prefix.', 'Tìm key trong mã nguồn (sk-..., AIza...) và chuyển sang biến môi trường không có tiền tố NEXT_PUBLIC_/VITE_.'),
            L(`Upload the real value to the Vault: ${VGIT} env push .env.local; static apps call external APIs via window.VibeDB.proxy with {{VAR_NAME}}.`, `Nạp giá trị thật lên Vault: ${VGIT} env push .env.local; app tĩnh gọi API ngoài qua window.VibeDB.proxy với {{TEN_BIEN}}.`),
            L(`Or fix it with one command: ${VGIT} vault fix --dry-run (preview) then ${VGIT} vault fix.`, `Hoặc sửa bằng 1 lệnh: ${VGIT} vault fix --dry-run (xem trước) rồi ${VGIT} vault fix.`),
          ],
        });
      }
    }
  }

  const zipBuf = buildZipBuffer(entries);
  // API nhận tối đa 50MB JSON (zip base64 ~ +33%) -> gói nên dưới ~35MB
  if (zipBuf.length > 35 * 1024 * 1024) {
    fail(L('package', 'đóng gói'), L(`Build package ${(zipBuf.length / 1048576).toFixed(1)}MB exceeds the ~35MB limit.`, `Gói build ${(zipBuf.length / 1048576).toFixed(1)}MB vượt giới hạn ~35MB.`), {
      det,
      hints: [L('Reduce the size: compress large images or move them to a CDN, drop unused libraries, check Next.js serverExternalPackages.', 'Giảm kích thước: nén/chuyển ảnh lớn ra CDN, bỏ thư viện không dùng, kiểm tra serverExternalPackages của Next.js.')],
    });
  }
  const commitHash = crypto.createHash('sha1').update(zipBuf).digest('hex').slice(0, 7);

  fs.mkdirSync(VGIT_DIR, { recursive: true });
  fs.writeFileSync(STAGED_ZIP, zipBuf);
  const meta = {
    ownerHandle: cfg.ownerHandle,
    projectSlug: cfg.projectSlug,
    apiUrl: cfg.apiUrl || DEFAULT_API,
    commitHash,
    commitMessage: message,
    buildFolder: detectedBuildFolder,
    filesCount: entries.length,
    sqlCount: sqlEntries.length,
    detectedTables,
    zipBytes: zipBuf.length,
    forceSql,
    buildDurationMs,
    committedAt: new Date().toISOString(),
  };
  fs.writeFileSync(STAGED_META, JSON.stringify(meta, null, 2), 'utf8');

  clearLastError();
  const creds = readGlobalCredentials();
  console.log(`\n✓ [vgit commit #${commitHash}] "${message}" — Build & SQL Preflight OK`);
  console.log(L(`  • Artifact package: ${meta.filesCount} files (${meta.sqlCount} SQL${detectedTables.length ? `: ${detectedTables.join(', ')}` : ''}) • ${(meta.zipBytes / 1024).toFixed(1)} KB`, `  • Gói Artifact: ${meta.filesCount} files (${meta.sqlCount} SQL${detectedTables.length ? `: ${detectedTables.join(', ')}` : ''}) • ${(meta.zipBytes / 1024).toFixed(1)} KB`));
  console.log(L(`  • Packaged and ready at .vgit/staged-artifact.zip`, `  • Đã đóng gói sẵn sàng tại .vgit/staged-artifact.zip`));
  if (!creds?.token) {
    console.log(L(`  ⚠️ CLI not logged in: run 'vgit login --web' or 'vgit login --token <token>' before pushing.`, `  ⚠️ Chưa đăng nhập CLI: chạy 'vgit login --web' hoặc 'vgit login --token <token>' trước khi push.`));
  }
  if (!opts.fromDeploy) console.log(L(`\nRun this next to publish:\n  ${VGIT} push\n`, `\nChạy lệnh tiếp theo để phát hành:\n  ${VGIT} push\n`));
  return meta;
}

/** Header kèm token đăng nhập (API bắt buộc từ Sprint 0). */
function authHeaders(creds, extra = {}) {
  if (!creds?.token) {
    abort(L(`⛔ Not logged in. Run: ${VGIT} login --web`, `⛔ Chưa đăng nhập. Hãy chạy: ${VGIT} login --web`));
  }
  return { ...extra, Authorization: `Bearer ${creds.token}` };
}

/** Thông báo dễ hiểu khi token hết hạn hoặc không đủ quyền. */
function explainAuthError(resp, data) {
  if (resp.status === 403 && data?.code === 'TERMS_REQUIRED') abortTermsRequired(data.legalUrl);
  if (resp.status === 401) {
    abort(L(`⛔ Your login session has expired or is invalid. Run again: ${VGIT} login --web`, `⛔ Phiên đăng nhập đã hết hạn hoặc không hợp lệ. Hãy chạy lại: ${VGIT} login --web`));
  }
  if (resp.status === 403) {
    abort(L(
      `⛔ The current account has no permission on this app: ${data?.error ?? ''}\n` +
        `   • Someone else's app: the owner must invite you as a collaborator (maintainer to deploy) — accept it in Workspace → Projects.\n` +
        `   • To use your own app: ${VGIT} init <your-account> <app-name> (edit ownerHandle in .vgit/config.json).`,
      `⛔ Tài khoản hiện tại không có quyền trên app này: ${data?.error ?? ''}\n` +
        `   • App của người khác: chủ app cần mời bạn làm cộng tác viên (maintainer để deploy) — nhận lời ở Workspace → Projects.\n` +
        `   • Muốn dùng app của chính bạn: ${VGIT} init <ten-tai-khoan-cua-ban> <ten-app> (sửa ownerHandle trong .vgit/config.json).`,
    ));
  }
}

/** GET 1 URL của app. Tên miền *.localhost (máy dev) được gọi qua API kèm header Host. */
function probeUrl(appUrl, apiUrl) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(appUrl);
    } catch {
      resolve({ status: 0, error: L('Invalid URL', 'URL không hợp lệ') });
      return;
    }
    let reqUrl = target;
    const headers = { 'User-Agent': 'vgit-cli healthcheck' };
    if (target.hostname.endsWith('.localhost')) {
      const api = new URL(apiUrl);
      reqUrl = new URL(target.pathname + target.search, `${api.protocol}//${api.hostname}:${target.port || api.port}`);
      headers.Host = target.host;
    }
    const lib = reqUrl.protocol === 'https:' ? https : http;
    const req = lib.request(reqUrl, { method: 'GET', headers, timeout: 20_000 }, (res) => {
      let body = '';
      res.on('data', (c) => {
        if (body.length < 4000) body += c.toString();
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ status: 0, error: err.message }));
    req.end();
  });
}

async function fetchAppLogs(apiUrl, owner, slug, creds) {
  try {
    const r = await apiFetch(`${apiUrl}/api/deployments/logs/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}?bytes=65536`, { headers: authHeaders(creds) });
    const d = await r.json().catch(() => ({}));
    return String(d.log ?? '');
  } catch {
    return '';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (n) => (n / 1048576).toFixed(1);

/**
 * Tải gói build theo từng phần (mỗi request vài giây → không vướng giới hạn 100 giây của Cloudflare),
 * rồi chờ server xử lý ở nền. Trả { status, data } giống hệt POST /push-artifact.
 * Server cũ chưa có /uploads → trả null để dùng cách gửi một lần.
 *
 * Server bật Cloudflare R2 → nhận thêm directUrl: PUT cả gói thẳng lên R2 (không qua VPS). Mạng chặn R2 /
 * lỗi → tự quay về cách chia phần. Tắt hẳn tải thẳng: VIBEGIT_PUSH_NO_DIRECT=1.
 */
async function putDirectToR2(directUrl, zipBuf) {
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // Thời gian chờ theo dung lượng: tối thiểu 2 phút, cộng 1 phút mỗi 10 MB
      const r = await fetch(directUrl, {
        method: 'PUT',
        body: zipBuf,
        signal: AbortSignal.timeout(120_000 + Math.ceil(zipBuf.length / 10_485_760) * 60_000),
      });
      await r.arrayBuffer().catch(() => undefined);
      if (r.ok) return null;
      lastErr = `HTTP ${r.status}`;
      if (r.status === 403 || r.status === 400) break; // URL hết hạn / sai chữ ký: thử lại vô ích
    } catch (err) {
      lastErr = err.message;
    }
    if (attempt < 3) {
      console.log(L(`  ⚠ Direct upload to R2 failed (${lastErr}) — retry ${attempt + 1}...`, `  ⚠ Tải thẳng lên R2 lỗi (${lastErr}) — thử lại lần ${attempt + 1}...`));
      await sleep(2000 * attempt);
    }
  }
  return lastErr || L('unknown error', 'lỗi không rõ');
}

/**
 * Server đang bận (503 SERVER_BUSY / UPLOADS_BUSY + Retry-After: hàng đợi xử lý gói build đầy) → chờ rồi gọi lại,
 * tối đa ~10 phút. Lỗi 503 khác (gateway) trả nguyên cho nơi gọi.
 */
async function fetchRetryBusy(url, init) {
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    const r = await apiFetch(url, init);
    if (r.status !== 503 || Date.now() > deadline) return r;
    const data = await r.clone().json().catch(() => ({}));
    if (data.code !== 'SERVER_BUSY' && data.code !== 'UPLOADS_BUSY') return r;
    const wait = Math.min(120, Math.max(5, Number(r.headers.get('retry-after')) || 30));
    console.log(L(`  ⏳ VibeGit is busy processing another build package — retrying in ${wait}s...`, `  ⏳ VibeGit đang bận xử lý gói build khác — thử lại sau ${wait}s...`));
    await sleep(wait * 1000);
  }
}

async function pushArtifactChunked(apiUrl, creds, body, zipBuf) {
  const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
  const jsonHeaders = authHeaders(creds, { 'Content-Type': 'application/json' });
  const { zipBase64: _unused, ...rest } = body;
  const { ownerHandle, projectSlug, ...meta } = rest;
  const openUpload = async (direct) => {
    const create = await fetchRetryBusy(`${apiUrl}/api/deployments/uploads`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ ownerHandle, projectSlug, totalBytes: zipBuf.length, sha256, meta, direct }),
    });
    if (create.status === 404 || create.status === 405) return { legacy: true };
    const opened = await create.json().catch(() => ({}));
    if (!create.ok) return { failed: { status: create.status, data: opened } };
    return { opened };
  };

  let o = await openUpload(process.env.VIBEGIT_PUSH_NO_DIRECT !== '1');
  if (o.legacy) return null;
  if (o.failed) return o.failed;

  if (o.opened.directUrl) {
    console.log(L(`  ↑ Uploading ${mb(zipBuf.length)} MB directly to Cloudflare R2...`, `  ↑ Tải thẳng ${mb(zipBuf.length)} MB lên Cloudflare R2...`));
    const directErr = await putDirectToR2(o.opened.directUrl, zipBuf);
    if (!directErr) {
      console.log(L(`  ↑ Uploaded ${mb(zipBuf.length)}/${mb(zipBuf.length)} MB (100%) via R2`, `  ↑ Đã tải ${mb(zipBuf.length)}/${mb(zipBuf.length)} MB (100%) qua R2`));
      return finishUpload(apiUrl, creds, jsonHeaders, o.opened.uploadId);
    }
    console.log(L(`  ⚠ Could not upload directly to R2 (${directErr}) — switching to chunked upload via the VibeGit API.`, `  ⚠ Không tải thẳng lên R2 được (${directErr}) — chuyển sang gửi từng phần qua VibeGit API.`));
    o = await openUpload(false);
    if (o.legacy) return null;
    if (o.failed) return o.failed;
  }

  const { uploadId, chunkSize, totalChunks } = o.opened;
  const putChunk = async (i) => {
    const part = zipBuf.subarray(i * chunkSize, Math.min(zipBuf.length, (i + 1) * chunkSize));
    let lastErr = '';
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const r = await apiFetch(`${apiUrl}/api/deployments/uploads/${uploadId}/chunks/${i}`, {
          method: 'PUT',
          headers: authHeaders(creds, { 'Content-Type': 'application/octet-stream' }),
          body: part,
          signal: AbortSignal.timeout(90_000),
        });
        if (r.ok) return null;
        const d = await r.json().catch(() => ({}));
        // Lỗi phía người dùng (quyền, phiên hết hạn...) → dừng luôn; lỗi mạng/gateway → thử lại
        if (r.status < 500 && r.status !== 408 && r.status !== 429) return { status: r.status, data: d };
        lastErr = `HTTP ${r.status}`;
      } catch (err) {
        lastErr = err.message;
      }
      if (attempt < 5) {
        console.log(L(`  ⚠ Chunk ${i + 1}/${totalChunks} failed (${lastErr}) — retry ${attempt + 1}...`, `  ⚠ Phần ${i + 1}/${totalChunks} lỗi (${lastErr}) — thử lại lần ${attempt + 1}...`));
        await sleep(2000 * attempt);
      }
    }
    return { status: 0, data: { error: L(`Could not send chunk ${i + 1}/${totalChunks} after 5 attempts (${lastErr}).`, `Không gửi được phần ${i + 1}/${totalChunks} sau 5 lần thử (${lastErr}).`) } };
  };

  let sent = 0;
  for (let i = 0; i < totalChunks; i++) {
    const failed = await putChunk(i);
    if (failed) return failed;
    sent = Math.min(zipBuf.length, (i + 1) * chunkSize);
    console.log(L(`  ↑ Uploaded ${mb(sent)}/${mb(zipBuf.length)} MB (${Math.round((sent / zipBuf.length) * 100)}%)`, `  ↑ Đã tải ${mb(sent)}/${mb(zipBuf.length)} MB (${Math.round((sent / zipBuf.length) * 100)}%)`));
  }

  return finishUpload(apiUrl, creds, jsonHeaders, uploadId);
}

/** Gọi complete rồi chờ server xử lý gói build ở nền. Trả { status, data } giống POST /push-artifact. */
async function finishUpload(apiUrl, creds, jsonHeaders, uploadId) {
  const done = await fetchRetryBusy(`${apiUrl}/api/deployments/uploads/${uploadId}/complete`, { method: 'POST', headers: jsonHeaders, body: '{}' });
  if (!done.ok) return { status: done.status, data: await done.json().catch(() => ({})) };

  console.log(L('  ⏳ VibeGit is processing the build package (unpacking, security checks, running SQL, starting the app)...', '  ⏳ VibeGit đang xử lý gói build (giải nén, kiểm tra bảo mật, chạy SQL, khởi động app)...'));
  const started = Date.now();
  let lastNote = started;
  let netErrors = 0;
  while (Date.now() - started < 20 * 60_000) {
    await sleep(2000);
    let st;
    try {
      const r = await apiFetch(`${apiUrl}/api/deployments/uploads/${uploadId}`, { headers: authHeaders(creds), signal: AbortSignal.timeout(30_000) });
      st = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (r.status >= 500 && ++netErrors < 15) continue;
        return { status: r.status, data: st };
      }
      netErrors = 0;
    } catch {
      if (++netErrors < 15) continue;
      return { status: 0, data: { error: L('Lost connection while waiting for VibeGit to process the build package.', 'Mất kết nối khi chờ VibeGit xử lý gói build.') } };
    }
    if (st.state === 'done') return { status: st.status, data: st.result ?? {} };
    if (Date.now() - lastNote >= 15_000) {
      lastNote = Date.now();
      console.log(L(`  … still processing (${Math.round((Date.now() - started) / 1000)}s)`, `  … vẫn đang xử lý (${Math.round((Date.now() - started) / 1000)}s)`));
    }
  }
  return { status: 0, data: { error: L('VibeGit has not finished processing the build package after 20 minutes. Check the Deployments tab on VibeGit or run vgit push again.', 'Quá 20 phút VibeGit vẫn chưa xử lý xong gói build. Xem tab Deployments trên VibeGit hoặc chạy lại vgit push.') } };
}

async function cmdPush(args = [], opts = {}) {
  if (!fs.existsSync(STAGED_META) || !fs.existsSync(STAGED_ZIP)) {
    fail('push', L('No build has been packaged yet.', 'Chưa có bản build nào được đóng gói.'), { hints: [L(`Run ${VGIT} deploy (or ${VGIT} commit -m "..." first).`, `Chạy ${VGIT} deploy (hoặc ${VGIT} commit -m "..." trước).`)] });
  }
  // Vault Guard lần nữa trước khi đẩy (mã nguồn có thể đã đổi sau vgit commit); deploy đã quét ở bước commit
  if (!opts.secretScanned) {
    secretScanGate(path.resolve(CWD, fs.existsSync(CONFIG_FILE) ? readConfig().targetDir || '.' : '.'), { skip: args.includes('--skip-secret-scan') });
  }

  const meta = JSON.parse(fs.readFileSync(STAGED_META, 'utf8'));
  const zipBuf = fs.readFileSync(STAGED_ZIP);
  // Không tin apiUrl trong .vgit/staged-commit.json (file trong dự án, có thể đến từ repo lạ) — xem readConfig()
  const apiUrl = DEFAULT_API.replace(/\/$/, '');
  const creds = readGlobalCredentials();
  const targetHandle = appOwner(meta.ownerHandle, creds);
  if (creds?.token) await ensureTermsAccepted(creds, apiUrl);

  const asCollaborator = !!creds?.handle && targetHandle !== creds.handle;
  console.log(
    asCollaborator
      ? L(`\n🚀 [vgit push] Pushing Build #${meta.commitHash} (${(meta.zipBytes / 1024).toFixed(1)} KB) to app @${targetHandle}/${meta.projectSlug} (you are collaborator @${creds.handle})...`, `\n🚀 [vgit push] Đang đẩy bản Build #${meta.commitHash} (${(meta.zipBytes / 1024).toFixed(1)} KB) vào app @${targetHandle}/${meta.projectSlug} (bạn là cộng tác viên @${creds.handle})...`)
      : L(`\n🚀 [vgit push] Pushing Build #${meta.commitHash} (${(meta.zipBytes / 1024).toFixed(1)} KB) with account @${targetHandle}...`, `\n🚀 [vgit push] Đang đẩy bản Build #${meta.commitHash} (${(meta.zipBytes / 1024).toFixed(1)} KB) với tài khoản @${targetHandle}...`),
  );

  const headers = authHeaders(creds, { 'Content-Type': 'application/json' });
  const pushBody = {
    ownerHandle: targetHandle,
    projectSlug: meta.projectSlug,
    commitHash: meta.commitHash,
    commitMessage: meta.commitMessage,
    branch: 'main',
    allowDestructiveSql: meta.forceSql === true,
    buildDurationMs: meta.buildDurationMs || undefined,
  };

  let resp;
  let data;
  try {
    const chunked = process.env.VIBEGIT_PUSH_LEGACY === '1' ? null : await pushArtifactChunked(apiUrl, creds, pushBody, zipBuf);
    if (chunked) {
      resp = { status: chunked.status, ok: chunked.status >= 200 && chunked.status < 300, statusText: chunked.status ? '' : L('network error', 'lỗi mạng') };
      data = chunked.data ?? {};
    } else {
      // API cũ (chưa có /uploads): gửi cả gói một lần
      resp = await apiFetch(`${apiUrl}/api/deployments/push-artifact`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...pushBody, zipBase64: zipBuf.toString('base64') }),
      });
      data = await resp.json().catch(() => ({}));
    }
  } catch (err) {
    fail('push', L(`Could not connect to the VibeGit API (${apiUrl}): ${err.message}`, `Không kết nối được VibeGit API (${apiUrl}): ${err.message}`), {
      hints: [L('Check your network / that the API is running. To change the API address: set VGIT_API_URL (or VIBEGIT_API_URL) or reinstall with --api <url>.', 'Kiểm tra mạng / API đang chạy. Đổi địa chỉ API: đặt biến VGIT_API_URL (hoặc VIBEGIT_API_URL) hoặc cài lại với --api <url>.')],
    });
  }

  explainAuthError(resp, data);
  if (!resp.ok) {
    fail('push', resp.status ? L(`VibeGit rejected the build (HTTP ${resp.status}): ${data.error ?? resp.statusText}`, `VibeGit từ chối bản build (HTTP ${resp.status}): ${data.error ?? resp.statusText}`) : L(`Could not upload the build to VibeGit: ${data.error ?? 'network error'}`, `Không tải được bản build lên VibeGit: ${data.error ?? 'lỗi mạng'}`), {
      output: Array.isArray(data.logs) ? data.logs.join('\n') : Array.isArray(data.buildLogs) ? data.buildLogs.join('\n') : '',
      hints: [
        ...(/sql|SQL|migration/i.test(String(data.error)) ? [L('Error running the .sql file on VibeGit: fix the reported SQL statement, or add --no-sql if the app uses its own database (Supabase...).', 'Lỗi khi chạy file .sql trên VibeGit: sửa câu SQL được báo, hoặc thêm --no-sql nếu app dùng CSDL riêng (Supabase...).')] : []),
        ...([413, 522, 524].includes(resp.status)
          ? [
              L(`The upload is too large/too slow (${(fs.statSync(STAGED_ZIP).size / 1048576).toFixed(1)} MB) — Cloudflare cuts the connection after 100 seconds. Try again when the network is more stable: ${VGIT} push (no rebuild needed).`, `Gói tải lên quá lớn/quá chậm (${(fs.statSync(STAGED_ZIP).size / 1048576).toFixed(1)} MB) — Cloudflare cắt kết nối sau 100 giây. Thử lại khi mạng ổn định hơn: ${VGIT} push (không cần build lại).`),
              L('This is not a bug in your code; if it keeps happening, tell the VibeGit team.', 'Đây không phải lỗi trong code của bạn; nếu lặp lại, báo cho đội VibeGit.'),
            ]
          : []),
      ],
    });
  }

  console.log(L(`✓ Uploaded to VibeGit (0% server CPU for the build)!`, `✓ Đã tải lên VibeGit (0% CPU build trên Server)!`));
  const isServerApp = /node-standalone/.test(String(data.manifest?.runtimeType ?? data.deployment?.framework ?? ''));
  const appUrl = data.appUrl || data.deployment.autoSubdomainUrl;
  // Link chính: gốc tên miền riêng (bắt buộc với Next.js/Node; app tĩnh dùng được cả /live)
  console.log(L(`  • Open app        : ${appUrl}`, `  • Mở app          : ${appUrl}`));
  console.log(L(`  • Official domain : ${data.deployment.autoSubdomainUrl}`, `  • Tên miền chính thức: ${data.deployment.autoSubdomainUrl}`));
  // App cũ (*.vibegit.app) chạy được cả ở tên miền chính *.vigebit.app
  for (const alt of Array.isArray(data.alternateUrls) ? data.alternateUrls : []) console.log(L(`  • New domain link : ${alt}`, `  • Link tên miền mới: ${alt}`));
  if (!isServerApp) console.log(L(`  • Fallback link   : ${data.liveArtifactUrl}`, `  • Link dự phòng    : ${data.liveArtifactUrl}`));
  // Viral loop: link preview đúng bản build này + trang bình luận để gửi khách / co-founder duyệt ngay
  if (data.preview?.pageUrl) {
    console.log(L(`  • 🔗 Send for review: ${data.preview.pageUrl}`, `  • 🔗 Gửi khách duyệt: ${data.preview.pageUrl}`));
    console.log(L(`      (shows exactly build #${String(data.preview.commitHash ?? '').slice(0, 7)} + inline comments, no login needed)`, `      (xem đúng bản #${String(data.preview.commitHash ?? '').slice(0, 7)} + bình luận trực tiếp, không cần đăng nhập)`));
  }
  console.log(L(`  • VibeGit page    : ${data.deployment.localUrl}`, `  • Trang VibeGit    : ${data.deployment.localUrl}`));
  if (data.deploymentId) console.log(L(`  • Deploy details  : ${data.deployment.localUrl}/deployments/${data.deploymentId}`, `  • Chi tiết deploy  : ${data.deployment.localUrl}/deployments/${data.deploymentId}`));
  if (data.deployment.databaseSchema) {
    console.log(L(`  • SQL DB schema   : ${data.deployment.databaseSchema} (${data.deployment.tablesCreated?.length ?? 0} tables)`, `  • CSDL SQL Schema  : ${data.deployment.databaseSchema} (${data.deployment.tablesCreated?.length ?? 0} bảng)`));
  }
  if (data.skippedSensitiveFiles?.length) {
    console.log(L(`  • Secret files dropped: ${data.skippedSensitiveFiles.join(', ')}`, `  • Đã bỏ file bí mật: ${data.skippedSensitiveFiles.join(', ')}`));
  }

  // Kiểm tra app chạy thật: gọi trang chủ (app Node cần vài giây để khởi động)
  let probe = { status: 0 };
  const deadline = Date.now() + (isServerApp ? 40_000 : 8_000);
  do {
    probe = await probeUrl(appUrl, apiUrl);
    if (probe.status > 0 && probe.status < 500) break;
    await new Promise((r) => setTimeout(r, 2000));
  } while (Date.now() < deadline);

  if (probe.status > 0 && probe.status < 400) {
    console.log(L(`  • Run status       : 🟢 RUNNING (HTTP ${probe.status})`, `  • Trạng thái Run   : 🟢 RUNNING (HTTP ${probe.status})`));
    clearLastError();
  } else if (probe.status >= 400 && probe.status < 500 && !(probe.status === 404 && !isServerApp)) {
    // App Node có thể cố ý trả 401/403/404 ở "/" (cần đăng nhập, chỉ có API...). App tĩnh 404 ở trang chủ = hỏng thật.
    console.log(L(`  • Run status       : 🟡 HTTP ${probe.status} on the home page (the app is still running; check the path / login)`, `  • Trạng thái Run   : 🟡 HTTP ${probe.status} ở trang chủ (app vẫn chạy; kiểm tra lại đường dẫn / đăng nhập)`));
    clearLastError();
  } else {
    const logs = isServerApp ? await fetchAppLogs(apiUrl, targetHandle, meta.projectSlug, creds) : '';
    fail(L('run app', 'chạy app'), L(`Uploaded, but the app did not respond correctly (${probe.status ? `HTTP ${probe.status}` : probe.error || 'no response'}) at ${appUrl}.`, `Đã tải lên nhưng app không trả lời đúng (${probe.status ? `HTTP ${probe.status}` : probe.error || 'không phản hồi'}) tại ${appUrl}.`), {
      output: [logs, probe.body ? L(`--- Home page response ---\n${probe.body}`, `--- Phản hồi trang chủ ---\n${probe.body}`) : ''].filter(Boolean).join('\n'),
      hints: [
        isServerApp ? L(`Read the server log above (or ${VGIT} logs): usually a runtime environment variable is missing → ${VGIT} env push .env.local then deploy again.`, `Đọc log server ở trên (hoặc ${VGIT} logs): thường do thiếu biến môi trường lúc chạy → ${VGIT} env push .env.local rồi deploy lại.`) : L('Check index.html and asset paths (base must be "/").', 'Kiểm tra index.html và đường dẫn asset (base phải là "/").'),
        L(`Go back to the previous build: ${VGIT} rollback`, `Quay lại bản trước: ${VGIT} rollback`),
      ],
    });
  }
  console.log('');
}

function cmdStatus() {
  const cfg = readConfig();
  console.log(`\n=== VibeGit Local Workspace ===`);
  console.log(`User/App: @${cfg.ownerHandle}/${cfg.projectSlug}`);
  if (fs.existsSync(STAGED_META)) {
    const meta = JSON.parse(fs.readFileSync(STAGED_META, 'utf8'));
    console.log(`Staged Commit: #${meta.commitHash} — "${meta.commitMessage}"`);
    console.log(`Artifact Size: ${(meta.zipBytes / 1024).toFixed(1)} KB (${meta.filesCount} files)`);
  } else {
    console.log(L('No commit staged yet.', 'Chưa có commit nào được staged.'));
  }
  console.log('');
}

async function cmdHistory() {
  const cfg = readConfig();
  const creds = readGlobalCredentials();
  const targetHandle = appOwner(cfg.ownerHandle, creds);
  const apiUrl = (cfg.apiUrl || DEFAULT_API).replace(/\/$/, '');

  const resp = await apiFetch(`${apiUrl}/api/deployments/history/${encodeURIComponent(targetHandle)}/${encodeURIComponent(cfg.projectSlug)}`, {
    headers: authHeaders(creds),
  });
  const data = await resp.json();
  explainAuthError(resp, data);
  if (!resp.ok) {
    console.error(L('⛔ Could not fetch history:', '⛔ Không lấy được lịch sử:'), data.error ?? resp.statusText);
    process.exit(1);
  }

  const history = Array.isArray(data.history) ? data.history : [];
  console.log(L(`\n=== Artifact Snapshot history (@${targetHandle}/${cfg.projectSlug}) ===`, `\n=== Lịch sử Artifact Snapshot (@${targetHandle}/${cfg.projectSlug}) ===`));
  if (history.length === 0) {
    console.log(L('No snapshots saved yet. Run vgit push first.\n', 'Chưa có snapshot nào được lưu. Hãy chạy vgit push trước.\n'));
    return;
  }

  history.forEach((item, idx) => {
    const badge = idx === 0 ? L(' (latest)', ' (mới nhất)') : '';
    console.log(`  ${idx + 1}. [${item.versionId || item.commitHash}]${badge} — #${item.commitHash} "${item.commitMessage}"`);
    const fileTotal = item.totalFiles ?? item.fileCount ?? item.filesCount ?? (Array.isArray(item.files) ? item.files.length : 0);
    console.log(L(`     • Files: ${fileTotal} | Time: ${item.deployedAt}`, `     • Files: ${fileTotal} | Thời gian: ${item.deployedAt}`));
  });
  console.log(L(`\nTo restore an older build instantly:\n  vgit rollback [versionId]\n`, `\nĐể khôi phục bản cũ ngay lập tức:\n  vgit rollback [versionId]\n`));
}

async function cmdRollback(args) {
  const cfg = readConfig();
  const creds = readGlobalCredentials();
  const targetHandle = appOwner(cfg.ownerHandle, creds);
  const apiUrl = (cfg.apiUrl || DEFAULT_API).replace(/\/$/, '');
  const versionId = args[0] || undefined;

  const headers = authHeaders(creds, { 'Content-Type': 'application/json' });

  console.log(L(`\n⏪ Restoring a build for @${targetHandle}/${cfg.projectSlug}...`, `\n⏪ Đang khôi phục bản build cho @${targetHandle}/${cfg.projectSlug}...`));
  const resp = await apiFetch(`${apiUrl}/api/deployments/rollback`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ownerHandle: targetHandle,
      projectSlug: cfg.projectSlug,
      versionId,
    }),
  });

  const data = await resp.json();
  explainAuthError(resp, data);
  if (!resp.ok) {
    console.error(L('⛔ Rollback failed:', '⛔ Rollback thất bại:'), data.error ?? resp.statusText);
    process.exit(1);
  }

  console.log(L(`✓ Restored build #${data.restored.commitHash} ("${data.restored.commitMessage}")`, `✓ Đã khôi phục thành công bản #${data.restored.commitHash} ("${data.restored.commitMessage}")`));
  console.log(L(`  • Open app: ${data.appUrl || data.liveArtifactUrl}\n`, `  • Mở app: ${data.appUrl || data.liveArtifactUrl}\n`));
}

/** Xem log (stdout/stderr) của app Node/Next.js đang chạy trên VibeGit. */
async function cmdLogs() {
  const cfg = readConfig();
  const creds = readGlobalCredentials();
  const apiUrl = cfg.apiUrl || DEFAULT_API;
  const owner = appOwner(cfg.ownerHandle, creds);
  const resp = await apiFetch(`${apiUrl}/api/deployments/logs/${encodeURIComponent(owner)}/${encodeURIComponent(cfg.projectSlug)}`, {
    headers: authHeaders(creds),
  });
  const data = await resp.json().catch(() => ({}));
  explainAuthError(resp, data);
  if (!resp.ok) {
    console.error(L('⛔ Could not fetch logs:', '⛔ Không lấy được log:'), data.error ?? resp.statusText);
    process.exit(1);
  }
  console.log(data.log || L('(No logs yet — static apps have no logs, or the app is not running yet)', '(Chưa có log — app tĩnh không có log, hoặc app chưa chạy)'));
}

async function cmdEnv(args) {
  const cfg = readConfig();
  const creds = readGlobalCredentials();
  const targetHandle = appOwner(cfg.ownerHandle, creds);
  const apiUrl = (cfg.apiUrl || DEFAULT_API).replace(/\/$/, '');
  const action = args[0] || 'list';

  if (action === 'list') {
    const resp = await apiFetch(`${apiUrl}/api/deployments/env/${encodeURIComponent(targetHandle)}/${encodeURIComponent(cfg.projectSlug)}`, {
      headers: authHeaders(creds),
    });
    const data = await resp.json();
    explainAuthError(resp, data);
    console.log(`\n=== Encrypted .env Vault (@${targetHandle}/${cfg.projectSlug}) ===`);
    if (!data.vars || data.vars.length === 0) {
      console.log(L('No .env variables yet. Use: vgit env set KEY=VALUE or vgit env push .env\n', 'Chưa có biến .env nào. Dùng: vgit env set KEY=VALUE hoặc vgit env push .env\n'));
      return;
    }
    for (const v of data.vars) {
      console.log(`  • ${v.key} = ${v.maskedValue} ${v.isSecret ? '(SECRET)' : '(PUBLIC)'}`);
    }
    console.log('');
    return;
  }

  if (action === 'set' && args[1]) {
    const idx = args[1].indexOf('=');
    if (idx <= 0) {
      console.error(L('⛔ Wrong syntax. Use: vgit env set KEY=VALUE', '⛔ Sai cú pháp. Dùng: vgit env set KEY=VALUE'));
      process.exit(1);
    }
    const key = args[1].slice(0, idx).trim();
    const val = args[1].slice(idx + 1).trim();
    const resp = await apiFetch(`${apiUrl}/api/deployments/env/${encodeURIComponent(targetHandle)}/${encodeURIComponent(cfg.projectSlug)}`, {
      method: 'PUT',
      headers: authHeaders(creds, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ vars: { [key]: val } }),
    });
    const data = await resp.json();
    explainAuthError(resp, data);
    if (!resp.ok) {
      console.error(L('⛔ Error updating .env:', '⛔ Lỗi cập nhật .env:'), data.error ?? resp.statusText);
      process.exit(1);
    }
    console.log(L(`✓ Encrypted & saved variable ${key} to the VibeGit Vault.`, `✓ Đã mã hóa & lưu biến ${key} lên VibeGit Vault.`));
    return;
  }

  if (action === 'push') {
    const envPath = path.resolve(CWD, args[1] || ENV_FILE_CANDIDATES.find((f) => fs.existsSync(path.join(CWD, f))) || '.env');
    if (!fs.existsSync(envPath)) {
      console.error(L(`⛔ File not found: ${envPath}`, `⛔ Không tìm thấy file: ${envPath}`));
      process.exit(1);
    }
    const envText = fs.readFileSync(envPath, 'utf8');
    const resp = await apiFetch(`${apiUrl}/api/deployments/env/${encodeURIComponent(targetHandle)}/${encodeURIComponent(cfg.projectSlug)}`, {
      method: 'PUT',
      headers: authHeaders(creds, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ envText }),
    });
    const data = await resp.json();
    explainAuthError(resp, data);
    if (!resp.ok) {
      console.error(L('⛔ Error pushing .env:', '⛔ Lỗi đẩy .env:'), data.error ?? resp.statusText);
      process.exit(1);
    }
    console.log(L(`✓ Encrypted & synced ${data.count} variables from ${path.basename(envPath)} to the VibeGit Vault.`, `✓ Đã mã hóa & đồng bộ ${data.count} biến từ ${path.basename(envPath)} lên VibeGit Vault.`));
    return;
  }

  console.log(L('Syntax: vgit env list | vgit env set KEY=VALUE | vgit env push [.env]', 'Cú pháp: vgit env list | vgit env set KEY=VALUE | vgit env push [.env]'));
}

// ----------------------------------------------------------------------------- Quét key hardcode + vgit vault fix

/**
 * Mẫu secret hay bị AI (Cursor/Claude…) viết cứng vào mã nguồn.
 *  env      : tên biến .vault đề xuất (khớp tiền tố host dựng sẵn của Zero-Leak proxy: OPENAI_ → api.openai.com…)
 *  group    : (tùy chọn) nhóm bắt giữ chứa đúng giá trị secret
 *  severity : 'block' chặn commit/push/deploy; 'warn' chỉ cảnh báo (mẫu chung, dễ báo nhầm)
 *  check    : (tùy chọn) kiểm tra thêm; trả false để bỏ qua
 */
const SECRET_PATTERNS = [
  { id: 'private-key', label: L('Private key (PEM)', 'Khóa riêng (PEM)'), env: 'PRIVATE_KEY', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g, severity: 'block', fixable: false, raw: true },
  { id: 'anthropic', label: 'Anthropic API key', env: 'ANTHROPIC_API_KEY', re: /(?<![\w-])sk-ant-[A-Za-z0-9_-]{20,}/g, severity: 'block' },
  { id: 'openrouter', label: 'OpenRouter API key', env: 'OPENROUTER_API_KEY', re: /(?<![\w-])sk-or-v1-[A-Za-z0-9]{32,}/g, severity: 'block' },
  { id: 'openai', label: 'OpenAI API key', env: 'OPENAI_API_KEY', re: /(?<![\w-])sk-(?!ant-|or-v1-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, severity: 'block', contextual: true },
  { id: 'google', label: 'Google / Gemini API key', env: 'GEMINI_API_KEY', re: /(?<![\w-])AIza[0-9A-Za-z_-]{35}(?![\w-])/g, severity: 'block', firebasePublic: true },
  { id: 'stripe', label: 'Stripe secret key', env: 'STRIPE_SECRET_KEY', re: /(?<![\w-])(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}/g, severity: 'block' },
  { id: 'github', label: 'GitHub token', env: 'GITHUB_TOKEN', re: /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/g, severity: 'block' },
  { id: 'telegram', label: 'Telegram bot token', env: 'TELEGRAM_BOT_TOKEN', re: /(?<![\d:])\d{8,10}:AA[0-9A-Za-z_-]{33}(?![\w-])/g, severity: 'block' },
  { id: 'aws', label: 'AWS access key', env: 'AWS_ACCESS_KEY_ID', re: /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])/g, severity: 'block' },
  { id: 'slack', label: 'Slack token', env: 'SLACK_TOKEN', re: /(?<![\w-])xox[abprs]-[0-9A-Za-z-]{10,}/g, severity: 'block' },
  { id: 'groq', label: 'Groq API key', env: 'GROQ_API_KEY', re: /(?<![\w-])gsk_[A-Za-z0-9]{40,}/g, severity: 'block' },
  { id: 'xai', label: 'xAI API key', env: 'XAI_API_KEY', re: /(?<![\w-])xai-[A-Za-z0-9]{40,}/g, severity: 'block' },
  { id: 'huggingface', label: 'Hugging Face token', env: 'HF_TOKEN', re: /(?<![\w-])hf_[A-Za-z0-9]{30,}/g, severity: 'block' },
  { id: 'sendgrid', label: 'SendGrid API key', env: 'SENDGRID_API_KEY', re: /(?<![\w-])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{30,}/g, severity: 'block' },
  { id: 'resend', label: 'Resend API key', env: 'RESEND_API_KEY', re: /(?<![\w-])re_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/g, severity: 'block' },
  { id: 'supabase-service', label: 'Supabase service_role key', env: 'SUPABASE_SERVICE_ROLE_KEY', re: /(?<![\w-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, severity: 'block', check: isServiceRoleJwt },
  { id: 'bearer', label: L('Hard-coded "Bearer …" string', 'Chuỗi "Bearer …" viết cứng'), env: 'API_TOKEN', re: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/g, group: 1, severity: 'block', contextual: true },
  {
    id: 'generic',
    label: L('Hard-coded secret value', 'Giá trị bí mật gán cứng'),
    env: '',
    re: /\b([A-Za-z_][A-Za-z0-9_]*?(?:api[_-]?key|apikey|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|client[_-]?secret|password))["']?\s*[:=]\s*["'`]([^"'`\s]{16,})["'`]/gi,
    group: 2,
    nameGroup: 1,
    severity: 'warn',
  },
];

/** Host trong code quanh secret → tên biến (để proxy gắn đúng host dựng sẵn). */
const SECRET_HOST_HINTS = [
  [/api\.openai\.com/i, 'OPENAI_API_KEY'],
  [/api\.anthropic\.com/i, 'ANTHROPIC_API_KEY'],
  [/generativelanguage\.googleapis\.com/i, 'GEMINI_API_KEY'],
  [/api\.deepseek\.com/i, 'DEEPSEEK_API_KEY'],
  [/api\.groq\.com/i, 'GROQ_API_KEY'],
  [/openrouter\.ai/i, 'OPENROUTER_API_KEY'],
  [/api\.resend\.com/i, 'RESEND_API_KEY'],
  [/api\.vietqr\.io/i, 'VIETQR_API_KEY'],
  [/api-merchant\.payos\.vn/i, 'PAYOS_API_KEY'],
  [/my\.sepay\.vn/i, 'SEPAY_API_KEY'],
  [/openapi\.zalo\.me/i, 'ZALO_ACCESS_TOKEN'],
  [/api\.stripe\.com/i, 'STRIPE_SECRET_KEY'],
  [/api\.github\.com/i, 'GITHUB_TOKEN'],
];

const SCAN_EXTS = /\.(m?[jt]sx?|c[jt]s|vue|svelte|astro|html?|py|rb|php|go|java|kt|swift|dart|json|ya?ml|toml|ini|cfg|conf|properties|txt|md|sh|ps1)$/i;
const SCAN_SKIP_FILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'composer.lock', 'vgit.cmd']);
const SCAN_SKIP_DIRS = new Set([...SKIP_DIRS, ...BUILD_OUTPUT_DIRS, 'vendor', 'venv', '.venv', 'target', 'Pods', '.expo', '.cache', '.parcel-cache', '.nuxt', '.astro']);
const PLACEHOLDER_VALUE = /(x{5,}|X{5,}|\*{3,}|\.\.\.|…|your[-_ ]?|example|placeholder|dummy|changeme|replace[-_]?me|<|>|\{\{|\$\{|process\.env|import\.meta)/i;

function isServiceRoleJwt(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return payload?.role === 'service_role';
  } catch {
    return false;
  }
}

/** Giá trị trông như key thật (có chữ + số, đủ đa dạng), không phải chỗ giữ chỗ kiểu "sk-your-key-here". */
function looksLikeRealSecret(value) {
  if (!value || value.length < 16 || PLACEHOLDER_VALUE.test(value)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(value)).length;
  if (classes < 2 || !/[0-9]/.test(value)) return false;
  return new Set(value).size >= 8;
}

/** Che giữa key: chỉ để lộ vài ký tự đầu/cuối (không bao giờ in key đầy đủ ra màn hình / log / last-error.md). */
function maskSecret(value) {
  const v = String(value ?? '');
  if (v.length <= 12) return `${v.slice(0, 2)}••••`;
  const head = v.length >= 24 ? 8 : 4;
  return `${v.slice(0, head)}••••${v.slice(-4)}`;
}

function envNameFromIdentifier(name) {
  const snake = String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return /^[A-Z_][A-Z0-9_]*$/.test(snake) ? snake : '';
}

/** Quét 1 đoạn văn bản → danh sách phát hiện (giá trị thật nằm trong .value, chỉ dùng nội bộ). */
function scanTextForSecrets(text, rel = '') {
  const found = [];
  const taken = [];
  const overlaps = (s, e) => taken.some(([a, b]) => s < b && e > a);
  const isFirebaseFile = /\bauthDomain\b|firebaseConfig|initializeApp\s*\(/.test(text);
  for (const p of SECRET_PATTERNS) {
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text))) {
      const value = p.group ? m[p.group] : m[0];
      if (!value) continue;
      const start = p.group ? m.index + m[0].lastIndexOf(value) : m.index;
      const end = start + value.length;
      if (overlaps(start, end)) continue;
      if (!p.raw && !looksLikeRealSecret(value)) continue;
      if (p.check && !p.check(value)) continue;
      // apiKey của Firebase Web là khóa công khai theo thiết kế (giới hạn bằng Security Rules) → bỏ qua
      if (p.firebasePublic && isFirebaseFile) continue;
      const near = text.slice(Math.max(0, start - 600), Math.min(text.length, end + 600));
      let env = p.env;
      if (p.contextual) env = SECRET_HOST_HINTS.find(([re]) => re.test(near))?.[1] ?? (/deepseek/i.test(near) ? 'DEEPSEEK_API_KEY' : env);
      if (p.nameGroup) env = envNameFromIdentifier(m[p.nameGroup]) || 'APP_SECRET';
      const before = text.slice(0, start);
      const line = before.split('\n').length;
      const col = start - before.lastIndexOf('\n');
      taken.push([start, end]);
      found.push({ file: rel, line, col, start, end, value, id: p.id, label: p.label, env, severity: p.severity, fixable: p.fixable !== false });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

/** Quét mã nguồn dự án (bỏ node_modules, .git, .vgit, thư mục build, file .env*, file khóa). */
function scanProjectSecrets(rootDir) {
  const findings = [];
  const walk = (d, depth) => {
    if (depth > 12) return;
    let list = [];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (SCAN_SKIP_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.github')) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (isSecretFile(rel) || SCAN_SKIP_FILES.has(e.name) || /\.min\.(js|css)$/i.test(e.name) || !SCAN_EXTS.test(e.name)) continue;
      let text = '';
      try {
        if (fs.statSync(full).size > 1024 * 1024) continue;
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      if (text.includes('\u0000')) continue;
      findings.push(...scanTextForSecrets(text, rel));
    }
  };
  walk(rootDir, 0);
  assignSecretEnvNames(findings);
  return findings;
}

/** Cùng 1 giá trị → cùng 1 tên biến; 2 giá trị khác nhau cùng tên → thêm hậu tố _2, _3… */
function assignSecretEnvNames(findings) {
  const byValue = new Map();
  const used = new Map();
  for (const f of findings) {
    if (byValue.has(f.value)) {
      f.env = byValue.get(f.value);
      continue;
    }
    let name = f.env;
    for (let n = 2; used.has(name) && used.get(name) !== f.value; n++) name = `${f.env}_${n}`;
    used.set(name, f.value);
    byValue.set(f.value, name);
    f.env = name;
  }
}

function publicFinding(f) {
  return { file: f.file, line: f.line, col: f.col, type: f.id, label: f.label, severity: f.severity, env: f.env, masked: maskSecret(f.value), fixable: f.fixable };
}

function describeFindings(findings, limit = 20) {
  return findings.slice(0, limit).map((f) => `${f.file}:${f.line}  ${f.label}  ${maskSecret(f.value)}  → ${f.env}${f.severity === 'warn' ? L('  (warning)', '  (cảnh báo)') : ''}`);
}

/**
 * Chạy trước commit / push / deploy. Có secret "block" → dừng, in file:dòng (đã che) và lệnh sửa 1 bước.
 * Bỏ qua (không khuyến khích): --skip-secret-scan hoặc VGIT_SKIP_SECRET_SCAN=1.
 */
function secretScanGate(rootDir, { det = null, skip = false } = {}) {
  if (skip || process.env.VGIT_SKIP_SECRET_SCAN === '1') {
    console.log(L('⚠️  [Vault Guard] Skipped the hard-coded key scan (--skip-secret-scan).', '⚠️  [Vault Guard] Đã bỏ qua bước quét key hardcode (--skip-secret-scan).'));
    return;
  }
  const findings = scanProjectSecrets(rootDir);
  const blocking = findings.filter((f) => f.severity === 'block');
  const warns = findings.filter((f) => f.severity === 'warn');
  if (warns.length) {
    console.log(L(`⚠️  [Vault Guard] ${warns.length} value(s) look like secrets (not blocked):`, `⚠️  [Vault Guard] ${warns.length} giá trị trông giống secret (chưa chặn):`));
    for (const l of describeFindings(warns, 5)) console.log(`   • ${l}`);
    console.log(L(`   Move them to .vault: ${VGIT} vault fix --all`, `   Chuyển lên .vault: ${VGIT} vault fix --all`));
  }
  if (!blocking.length) {
    console.log(L(`🔐 [Vault Guard] No hard-coded API keys found in the source code.`, `🔐 [Vault Guard] Không thấy API key viết cứng trong mã nguồn.`));
    return;
  }
  const dirArg = path.resolve(rootDir) === path.resolve(CWD) ? '' : ` --dir ${path.relative(CWD, rootDir).replace(/\\/g, '/')}`;
  console.error(L(`\n🔑 [Vault Guard] Hard-coded API keys (masked):`, `\n🔑 [Vault Guard] API key viết cứng (đã che):`));
  for (const l of describeFindings(blocking)) console.error(`   • ${l}`);
  if (blocking.length > 20) console.error(L(`   … and ${blocking.length - 20} more (${VGIT} vault scan)`, `   … và ${blocking.length - 20} chỗ khác (${VGIT} vault scan)`));
  fail(L('hard-coded key scan', 'quét key hardcode'), L(`Found ${blocking.length} hard-coded API key(s)/secret(s) in the source code — they would leak when the code is pushed to GitHub or built for the browser.`, `Phát hiện ${blocking.length} API key/secret viết cứng trong mã nguồn — sẽ lộ khi đẩy code lên GitHub hoặc khi build ra trình duyệt.`), {
    det,
    output: describeFindings(blocking).join('\n'),
    hints: [
      L(`Fix with one command (preview): ${VGIT} vault fix${dirArg} --dry-run   → then run: ${VGIT} vault fix${dirArg}`, `Sửa bằng 1 lệnh (xem trước): ${VGIT} vault fix${dirArg} --dry-run   → rồi chạy: ${VGIT} vault fix${dirArg}`),
      L('vault fix encrypts the values into .vault (AES-256-GCM), replaces the hard-coded values with process.env.VAR_NAME (server) or window.VibeDB.proxy + {{VAR_NAME}} (browser), and backs up the original files to .vgit/backup/.', 'vault fix mã hóa giá trị lên .vault (AES-256-GCM), thay chỗ viết cứng bằng process.env.TEN_BIEN (server) hoặc window.VibeDB.proxy + {{TEN_BIEN}} (trình duyệt), sao lưu file gốc vào .vgit/backup/.'),
      L('A key that was ever committed to git / pushed to GitHub should be treated as leaked: create a new key at the provider and update it with vgit env set.', 'Key đã từng nằm trong git / đã đẩy lên GitHub thì coi như đã lộ: hãy tạo key mới ở nhà cung cấp rồi cập nhật bằng vgit env set.'),
    ],
  });
}

/** File chạy ở server (dùng process.env) hay ở trình duyệt (phải đi qua .vault proxy)? 'manual' = không tự sửa được. */
function classifySecretSide(rel, text, det) {
  const p = rel.toLowerCase();
  if (!/\.(m?[jt]sx?|c[jt]s|vue|svelte|astro|html?)$/.test(p)) return 'manual';
  if (/\.html?$/.test(p) || /(^|\/)public\//.test(p)) return 'client';
  if (/^\s*['"]use client['"]/m.test(text)) return 'client';
  if (/^\s*['"]use server['"]/m.test(text)) return 'server';
  if (/(^|\/)(api|server|functions|netlify\/functions|supabase\/functions|scripts|lib\/server)\//.test(p)) return 'server';
  if (/\.server\.[jt]sx?$|(^|\/)(middleware|route|server)\.[mc]?[jt]s$|\.c[jt]s$/.test(p)) return 'server';
  if (det?.framework === 'node-server') return 'server';
  if (det?.framework === 'next') {
    if (/(^|\/)(src\/)?app\//.test(p)) return 'server';
    if (/(^|\/)(src\/)?(components|pages)\//.test(p)) return 'client';
    return /\b(useState|useEffect|onClick|window\.|document\.)/.test(text) ? 'client' : 'server';
  }
  return 'client';
}

/** Khoảng chuỗi ('…', "…", `…`) bao quanh [start,end) trên cùng dòng, hoặc null. */
function enclosingStringLiteral(text, start, end) {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const lineEndRaw = text.indexOf('\n', end);
  const lineEnd = lineEndRaw < 0 ? text.length : lineEndRaw;
  for (let i = start - 1; i >= lineStart; i--) {
    const q = text[i];
    if (q !== "'" && q !== '"' && q !== '`') continue;
    if (text[i - 1] === '\\') continue;
    for (let j = end; j < lineEnd; j++) {
      if (text[j] === q && text[j - 1] !== '\\') return { open: i, close: j, quote: q };
    }
    return null;
  }
  return null;
}

function serverEnvExpr(env, text) {
  return /\bDeno\./.test(text) ? `Deno.env.get('${env}')` : `process.env.${env}`;
}

/** Vị trí cặp ngoặc tròn đóng tương ứng với '(' tại openIdx (bỏ qua nội dung chuỗi). */
function matchingParen(text, openIdx) {
  let depth = 0;
  let quote = '';
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

const PROXY_FETCH_JS = `
/* vgit vault fix: gọi API ngoài qua Zero-Leak proxy của .vault — key nằm trên server, không có trong code trình duyệt */
function vgitProxyFetch(url, init) {
  init = init || {};
  var headers = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : init.headers || {};
  return window.VibeDB.proxy(String(url), { method: init.method || 'GET', headers: headers, body: init.body }).then(function (r) {
    var data = r && 'data' in r ? r.data : r;
    return {
      ok: !!(r && r.ok),
      status: (r && r.status) || 502,
      headers: new Headers({ 'content-type': (r && r.contentType) || 'application/json' }),
      json: function () { return Promise.resolve(typeof data === 'string' ? JSON.parse(data) : data); },
      text: function () { return Promise.resolve(typeof data === 'string' ? data : JSON.stringify(data)); },
    };
  });
}
`;

const PROXY_FETCH_TS = `
/* vgit vault fix: gọi API ngoài qua Zero-Leak proxy của .vault — key nằm trên server, không có trong code trình duyệt */
type VgitProxyResult = { ok?: boolean; status?: number; contentType?: string; data?: unknown };
function vgitProxyFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const vdb = (window as unknown as { VibeDB: { proxy: (u: string, o: object) => Promise<VgitProxyResult> } }).VibeDB;
  const headers = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : init.headers || {};
  return vdb.proxy(String(url), { method: init.method || 'GET', headers, body: init.body }).then((r) => {
    const data = r && 'data' in r ? r.data : r;
    return {
      ok: !!r?.ok,
      status: r?.status || 502,
      headers: new Headers({ 'content-type': r?.contentType || 'application/json' }),
      json: async () => (typeof data === 'string' ? JSON.parse(data) : data),
      text: async () => (typeof data === 'string' ? data : JSON.stringify(data)),
    } as unknown as Response;
  });
}
`;

/**
 * Lập kế hoạch sửa 1 file (không ghi đĩa). Trả về nội dung mới + mô tả từng thay đổi.
 * Server: secret → process.env.X. Trình duyệt: secret → {{X}} và fetch(...) dùng nó → vgitProxyFetch(...) (window.VibeDB.proxy).
 */
function planSecretFix(rel, text, fileFindings, det) {
  const side = classifySecretSide(rel, text, det);
  const plan = { file: rel, side, changes: [], notes: [], next: text };
  if (side === 'manual') {
    plan.notes.push(L(`Cannot fix this file type automatically: replace the value with the environment variable ${[...new Set(fileFindings.map((f) => f.env))].join(', ')} (already uploaded to .vault).`, `Không tự sửa được loại file này: thay giá trị bằng biến môi trường ${[...new Set(fileFindings.map((f) => f.env))].join(', ')} (đã nạp lên .vault).`));
    return plan;
  }
  let out = text;
  const keyVars = new Set();
  for (const f of [...fileFindings].sort((a, b) => b.start - a.start)) {
    if (!f.fixable) {
      plan.notes.push(L(`${f.label} (line ${f.line}) must be moved to .vault manually (multi-line value).`, `${f.label} (dòng ${f.line}) cần chuyển thủ công vào .vault (giá trị nhiều dòng).`));
      continue;
    }
    const lit = enclosingStringLiteral(out, f.start, f.end);
    let replacement;
    let s = f.start;
    let e = f.end;
    if (side === 'server') {
      const expr = serverEnvExpr(f.env, out);
      if (!lit) {
        plan.notes.push(L(`Line ${f.line}: ${f.label} is not inside a string — replaced with the variable name, check the syntax.`, `Dòng ${f.line}: ${f.label} không nằm trong chuỗi — đã thay bằng tên biến, kiểm tra lại cú pháp.`));
        replacement = expr;
      } else if (lit.quote === '`') {
        replacement = `\${${expr}}`;
      } else {
        const pre = out.slice(lit.open + 1, f.start);
        const post = out.slice(f.end, lit.close);
        const parts = [pre && `${lit.quote}${pre}${lit.quote}`, expr, post && `${lit.quote}${post}${lit.quote}`].filter(Boolean);
        replacement = parts.join(' + ');
        s = lit.open;
        e = lit.close + 1;
      }
    } else {
      replacement = `{{${f.env}}}`;
      if (!lit) plan.notes.push(L(`Line ${f.line}: ${f.label} is not inside a string — check the syntax.`, `Dòng ${f.line}: ${f.label} không nằm trong chuỗi — kiểm tra lại cú pháp.`));
      const lineStart = out.lastIndexOf('\n', f.start - 1) + 1;
      const decl = out.slice(lineStart, f.start).match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[\w<>[\]|]+\s*)?=\s*["'`][^"'`]*$/);
      if (decl) keyVars.add(decl[1]);
    }
    plan.changes.push({ line: f.line, env: f.env, label: f.label, masked: maskSecret(f.value), to: side === 'server' ? replacement.replace(/^`|`$/g, '') : `{{${f.env}}}` });
    out = out.slice(0, s) + replacement + out.slice(e);
  }

  if (side === 'client' && plan.changes.length) {
    const envs = [...new Set(fileFindings.map((f) => f.env))];
    const fetchRe = /(?<![\w$.])(?:window\.|globalThis\.|self\.)?fetch\s*\(/g;
    const edits = [];
    let m;
    while ((m = fetchRe.exec(out))) {
      const open = m.index + m[0].length - 1;
      const close = matchingParen(out, open);
      if (close < 0) continue;
      const args = out.slice(open, close);
      const usesSecret = envs.some((env) => args.includes(`{{${env}}}`)) || [...keyVars].some((v) => new RegExp(`(?<![\\w$])${v.replace(/\$/g, '\\$')}(?![\\w$])`).test(args));
      if (usesSecret) edits.push([m.index, open]);
    }
    for (const [s, e] of edits.reverse()) out = `${out.slice(0, s)}vgitProxyFetch${out.slice(e)}`;
    if (edits.length) {
      plan.changes.push({ line: 0, env: '', label: 'fetch → window.VibeDB.proxy', masked: '', to: L(`${edits.length} fetch(...) call(s) → vgitProxyFetch(...)`, `${edits.length} lời gọi fetch(...) → vgitProxyFetch(...)`) });
      if (!out.includes('function vgitProxyFetch')) {
        const isTs = /\.(tsx?|mts|cts)$/i.test(rel) || /<script[^>]*lang=["']ts["']/i.test(out);
        const helper = isTs ? PROXY_FETCH_TS : PROXY_FETCH_JS;
        if (/\.(html?|vue|svelte|astro)$/i.test(rel)) {
          const firstCall = out.indexOf('vgitProxyFetch(');
          const closeTag = out.indexOf('</script>', firstCall);
          if (closeTag >= 0) out = `${out.slice(0, closeTag)}${helper}${out.slice(closeTag)}`;
          else plan.notes.push(L('No </script> found to insert the vgitProxyFetch function — insert it manually.', 'Không tìm thấy </script> để chèn hàm vgitProxyFetch — chèn thủ công.'));
        } else {
          out = `${out.replace(/\s*$/, '\n')}${helper}`;
        }
      }
    } else {
      plan.notes.push(L(
        `The key was changed to ${envs.map((e) => `{{${e}}}`).join(', ')} but no fetch(...) uses it: move the API call to window.VibeDB.proxy(url, { headers: { Authorization: 'Bearer {{${envs[0]}}}' } }) (browser SDKs such as new OpenAI({ dangerouslyAllowBrowser }) cannot be used with .vault).`,
        `Key đã đổi thành ${envs.map((e) => `{{${e}}}`).join(', ')} nhưng không thấy fetch(...) dùng nó: chuyển lời gọi API sang window.VibeDB.proxy(url, { headers: { Authorization: 'Bearer {{${envs[0]}}}' } }) (SDK chạy trong trình duyệt như new OpenAI({ dangerouslyAllowBrowser }) không dùng được với .vault).`,
      ));
    }
    const custom = envs.filter((e) => !/^(OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE_AI|DEEPSEEK|GROQ|OPENROUTER|TELEGRAM|RESEND|ZALO|PAYOS|VIETQR|SEPAY)_/.test(e));
    if (custom.length) {
      plan.notes.push(L(`The proxy only sends ${custom.join(', ')} to allowed hosts: set PROXY_ALLOWED_HOSTS, e.g. ${VGIT} env set "PROXY_ALLOWED_HOSTS=api.example.com=${custom.join('|')}".`, `Proxy chỉ gửi ${custom.join(', ')} tới host được phép: đặt PROXY_ALLOWED_HOSTS, vd. ${VGIT} env set "PROXY_ALLOWED_HOSTS=api.example.com=${custom.join('|')}".`));
    }
  }
  plan.next = out;
  return plan;
}

async function askYesNo(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(question)).trim().toLowerCase();
    return a === 'y' || a === 'yes' || a === 'c' || a === 'co' || a === 'có';
  } finally {
    rl.close();
  }
}

/** Ghi biến vào .env.local (Next.js) / .env để chạy local vẫn có giá trị (file này không bao giờ được đóng gói). */
function writeLocalEnvVars(rootDir, vars, det) {
  const file = path.join(rootDir, det?.framework === 'next' ? '.env.local' : '.env');
  let cur = '';
  try {
    cur = fs.readFileSync(file, 'utf8');
  } catch {
    // chưa có
  }
  const missing = Object.entries(vars).filter(([k]) => !new RegExp(`^\\s*(export\\s+)?${k}\\s*=`, 'm').test(cur));
  if (!missing.length) return null;
  const block = `${cur && !cur.endsWith('\n') ? '\n' : ''}# thêm bởi vgit vault fix (giá trị gốc cũng đã mã hóa trên .vault)\n${missing.map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
  fs.writeFileSync(file, cur + block, { encoding: 'utf8', mode: 0o600 });
  let ignored = false;
  try {
    ignored = /^\s*\.env(\*|\.\*|\.local)?\s*$/m.test(fs.readFileSync(path.join(rootDir, '.gitignore'), 'utf8'));
  } catch {
    // không có .gitignore
  }
  return { file: path.basename(file), count: missing.length, ignored };
}

/**
 * vgit vault scan | fix [--dry-run] [--yes] [--all] [--dir <thu-muc>] [--json]
 *  scan: liệt kê key hardcode (đã che).
 *  fix : nạp giá trị lên .vault (AES-256-GCM) rồi thay chỗ viết cứng bằng process.env.X / window.VibeDB.proxy + {{X}}.
 */
async function cmdVault(args) {
  const action = args[0] && !args[0].startsWith('-') ? args[0] : 'scan';
  const opt = (name) => args.includes(name);
  const dirIdx = args.indexOf('--dir');
  const cfg = fs.existsSync(CONFIG_FILE) ? readConfig() : null;
  const rootDir = path.resolve(CWD, dirIdx >= 0 && args[dirIdx + 1] ? args[dirIdx + 1] : cfg?.targetDir || '.');
  const findings = scanProjectSecrets(rootDir);

  if (action === 'scan') {
    if (opt('--json')) {
      console.log(JSON.stringify({ dir: rootDir, findings: findings.map(publicFinding) }, null, 2));
    } else if (!findings.length) {
      console.log(L(`\n🔐 [vgit vault] No hard-coded API keys found in ${path.relative(CWD, rootDir) || '.'}.\n`, `\n🔐 [vgit vault] Không thấy API key viết cứng trong ${path.relative(CWD, rootDir) || '.'}.\n`));
    } else {
      console.log(L(`\n🔎 [vgit vault] ${findings.length} hard-coded secret(s):`, `\n🔎 [vgit vault] ${findings.length} secret viết cứng:`));
      for (const l of describeFindings(findings, 50)) console.log(`   • ${l}`);
      console.log(L(`\nFix with one command: ${VGIT} vault fix --dry-run  (preview) → ${VGIT} vault fix\n`, `\nSửa bằng 1 lệnh: ${VGIT} vault fix --dry-run  (xem trước) → ${VGIT} vault fix\n`));
    }
    if (findings.some((f) => f.severity === 'block')) process.exitCode = 1;
    return;
  }

  if (action !== 'fix') {
    console.log(L(`Syntax: ${VGIT} vault scan [--json] | ${VGIT} vault fix [--dry-run] [--yes] [--all] [--dir <dir>]`, `Cú pháp: ${VGIT} vault scan [--json] | ${VGIT} vault fix [--dry-run] [--yes] [--all] [--dir <thu-muc>]`));
    return;
  }

  const dryRun = opt('--dry-run');
  const targets = findings.filter((f) => opt('--all') || f.severity === 'block');
  if (!targets.length) {
    console.log(L(`\n🔐 [vgit vault] No hard-coded keys need moving to .vault.${findings.length ? ` (${findings.length} warning(s): add --all to handle these values too)` : ''}\n`, `\n🔐 [vgit vault] Không có key viết cứng cần chuyển lên .vault.${findings.length ? ` (${findings.length} cảnh báo: thêm --all để xử lý cả các giá trị này)` : ''}\n`));
    return;
  }
  const det = detectProject(rootDir);
  const byFile = new Map();
  for (const f of targets) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);
  const plans = [...byFile].map(([rel, list]) => planSecretFix(rel, fs.readFileSync(path.join(rootDir, rel), 'utf8'), list, det));
  const vars = {};
  for (const f of targets) if (f.fixable) vars[f.env] = f.value;
  const serverVars = {};
  for (const p of plans) if (p.side !== 'client') for (const f of byFile.get(p.file)) if (f.fixable) serverVars[f.env] = f.value;

  console.log(L(`\n🔐 [vgit vault fix]${dryRun ? ' PREVIEW (--dry-run, nothing changed)' : ''} — ${targets.length} secret(s) in ${plans.length} file(s)`, `\n🔐 [vgit vault fix]${dryRun ? ' XEM TRƯỚC (--dry-run, chưa thay đổi gì)' : ''} — ${targets.length} secret trong ${plans.length} file`));
  console.log(L(`  Upload to .vault (AES-256-GCM): ${Object.keys(vars).map((k) => `${k}=${maskSecret(vars[k])}`).join(', ') || '(none)'}`, `  Nạp lên .vault (AES-256-GCM): ${Object.keys(vars).map((k) => `${k}=${maskSecret(vars[k])}`).join(', ') || '(không có)'}`));
  for (const p of plans) {
    console.log(`\n  ${p.file}  [${p.side === 'server' ? 'server → process.env' : p.side === 'client' ? L('browser → window.VibeDB.proxy', 'trình duyệt → window.VibeDB.proxy') : L('manual fix', 'sửa thủ công')}]`);
    for (const c of [...p.changes].sort((a, b) => (a.line || Infinity) - (b.line || Infinity))) console.log(c.line ? L(`    line ${c.line}: ${c.masked} → ${c.to}`, `    dòng ${c.line}: ${c.masked} → ${c.to}`) : `    ${c.to}`);
    for (const n of p.notes) console.log(`    ⚠️  ${n}`);
  }
  if (dryRun) {
    console.log(L(`\nRun for real: ${VGIT} vault fix${dirIdx >= 0 ? ` --dir ${args[dirIdx + 1]}` : ''}${opt('--all') ? ' --all' : ''}\n`, `\nChạy thật: ${VGIT} vault fix${dirIdx >= 0 ? ` --dir ${args[dirIdx + 1]}` : ''}${opt('--all') ? ' --all' : ''}\n`));
    return;
  }
  if (!opt('--yes')) {
    const ok = await askYesNo(L(`\nUpload ${Object.keys(vars).length} variable(s) to .vault and fix ${plans.filter((p) => p.changes.length).length} file(s)? (y/N) `, `\nNạp ${Object.keys(vars).length} biến lên .vault và sửa ${plans.filter((p) => p.changes.length).length} file? (y/N) `));
    if (!ok) {
      console.log(L(`Cancelled, nothing changed. (Run without asking: ${VGIT} vault fix --yes)\n`, `Đã hủy, chưa thay đổi gì. (Chạy không cần hỏi: ${VGIT} vault fix --yes)\n`));
      return;
    }
  }

  // 1) Nạp lên .vault trước — chỉ sửa code khi giá trị đã nằm an toàn trên Vault của chính user
  if (Object.keys(vars).length) {
    const vcfg = ensureConfig({ targetDir: path.relative(CWD, rootDir).replace(/\\/g, '/') || '.' });
    const creds = readGlobalCredentials();
    const owner = appOwner(vcfg.ownerHandle, creds);
    const apiUrl = (vcfg.apiUrl || DEFAULT_API).replace(/\/$/, '');
    let resp;
    let data = {};
    try {
      resp = await apiFetch(`${apiUrl}/api/deployments/env/${encodeURIComponent(owner)}/${encodeURIComponent(vcfg.projectSlug)}`, {
        method: 'PUT',
        headers: authHeaders(creds, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ vars }),
      });
      data = await resp.json().catch(() => ({}));
    } catch (err) {
      abort(L(`⛔ Could not connect to ${apiUrl} (${err.message}). No files were changed.`, `⛔ Không kết nối được ${apiUrl} (${err.message}). Chưa sửa file nào.`));
    }
    explainAuthError(resp, data);
    if (!resp.ok) abort(L(`⛔ Could not upload to .vault: ${data.error ?? resp.statusText}. No files were changed.`, `⛔ Không nạp được .vault: ${data.error ?? resp.statusText}. Chưa sửa file nào.`));
    console.log(L(`\n✓ Encrypted & saved ${Object.keys(vars).length} variable(s) to the .vault of @${owner}/${vcfg.projectSlug}: ${Object.keys(vars).join(', ')}`, `\n✓ Đã mã hóa & lưu ${Object.keys(vars).length} biến lên .vault của @${owner}/${vcfg.projectSlug}: ${Object.keys(vars).join(', ')}`));
  }

  // 2) Sao lưu file gốc rồi ghi bản đã sửa
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupRoot = path.join(VGIT_DIR, 'backup', `vault-fix-${stamp}`);
  let changed = 0;
  for (const p of plans) {
    const full = path.join(rootDir, p.file);
    const orig = fs.readFileSync(full, 'utf8');
    if (p.next === orig) continue;
    const backup = path.join(backupRoot, p.file);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, orig, 'utf8');
    fs.writeFileSync(full, p.next, 'utf8');
    changed++;
  }
  if (changed) console.log(L(`✓ Fixed ${changed} file(s) (originals: ${path.relative(CWD, backupRoot).replace(/\\/g, '/')}/ — .vgit/ is never packaged or committed).`, `✓ Đã sửa ${changed} file (bản gốc: ${path.relative(CWD, backupRoot).replace(/\\/g, '/')}/ — .vgit/ không bao giờ được đóng gói hay commit).`));

  // 3) Biến server: ghi thêm vào .env.local / .env để chạy local vẫn được
  if (Object.keys(serverVars).length) {
    const local = writeLocalEnvVars(rootDir, serverVars, det);
    if (local) {
      console.log(L(`✓ Added ${local.count} variable(s) to ${local.file} for local runs (not packaged to the server).`, `✓ Đã thêm ${local.count} biến vào ${local.file} để chạy local (không đóng gói lên server).`));
      if (!local.ignored) console.log(L(`⚠️  .gitignore does not list ${local.file} — add a ".env*" line so secrets are not committed by mistake.`, `⚠️  .gitignore chưa có ${local.file} — thêm dòng ".env*" để không commit nhầm secret.`));
    }
  }

  const left = scanProjectSecrets(rootDir).filter((f) => f.severity === 'block');
  if (left.length) {
    console.log(L(`\n⚠️  ${left.length} spot(s) still need a manual fix:`, `\n⚠️  Còn ${left.length} chỗ cần sửa thủ công:`));
    for (const l of describeFindings(left)) console.log(`   • ${l}`);
  } else {
    console.log(L(`\n🔐 Source code is free of keys. Next: ${VGIT} deploy`, `\n🔐 Mã nguồn đã sạch key. Tiếp tục: ${VGIT} deploy`));
  }
  console.log(L('💡 A key that was ever in git / pushed to GitHub should be treated as leaked: create a new key at the provider, then update it with vgit env set.\n', '💡 Key từng nằm trong git / đã đẩy lên GitHub coi như đã lộ: tạo key mới ở nhà cung cấp rồi cập nhật bằng vgit env set.\n'));
}

// ----------------------------------------------------------------------------- vgit db (PostgreSQL của app)

/** Bảng chữ gọn cho terminal (cắt ô dài). */
function printTextTable(columns, rows, maxWidth = 40) {
  const cell = (v) => {
    if (v === null || v === undefined) return 'NULL';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    const one = s.replace(/\r?\n/g, ' ');
    return one.length > maxWidth ? `${one.slice(0, maxWidth - 1)}…` : one;
  };
  const widths = columns.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (vals) => vals.map((v, i) => v.padEnd(widths[i])).join(' | ');
  console.log(line(columns));
  console.log(widths.map((w) => '-'.repeat(w)).join('-+-'));
  for (const r of rows) console.log(line(columns.map((c) => cell(r[c]))));
}

async function cmdDb(args) {
  const cfg = readConfig();
  const creds = readGlobalCredentials();
  const apiUrl = (cfg.apiUrl || DEFAULT_API).replace(/\/$/, '');
  const owner = cfg.ownerHandle && cfg.ownerHandle !== 'me' ? cfg.ownerHandle : creds?.handle;
  const flag = (name) => args.includes(name);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const slug = (opt('--app') || cfg.projectSlug || '').replace(/\.vgit$/i, '');
  const action = args[0] || 'help';
  const base = `${apiUrl}/api/deployments/data/${encodeURIComponent(owner || '')}/${encodeURIComponent(slug)}/pg`;
  const headers = authHeaders(creds, { 'Content-Type': 'application/json', 'X-Vgit-Client': 'cli' });
  const asJson = flag('--json');

  const get = async (url) => {
    const resp = await apiFetch(url, { headers });
    const data = await resp.json().catch(() => ({}));
    explainAuthError(resp, data);
    if (!resp.ok) abort(`⛔ ${data.error ?? resp.statusText}`);
    return data;
  };

  if (action === 'schema') {
    const data = await get(`${base}/ai-schema`);
    if (asJson) console.log(JSON.stringify({ schemaName: data.schemaName, ddl: data.ddl, pgTables: data.pgTables, vibeTables: data.vibeTables }, null, 2));
    else console.log(data.markdown);
    return;
  }

  if (action === 'tables') {
    const data = await get(base);
    if (asJson) return console.log(JSON.stringify(data, null, 2));
    if (!data.enabled) return console.log(L('PostgreSQL is not enabled on this server.', 'PostgreSQL chưa bật trên máy chủ này.'));
    console.log(`\nSchema ${data.schemaName} (@${owner}/${slug})`);
    if (!data.tables.length) return console.log(L('  (no PostgreSQL tables yet)\n', '  (chưa có bảng PostgreSQL nào)\n'));
    for (const t of data.tables) {
      console.log(`  • ${t.name}${t.kind === 'view' ? ' (view)' : ''} — ${t.rowCount} ${L('rows', 'dòng')}: ${t.columns.map((c) => `${c.name} ${c.type}`).join(', ')}`);
    }
    console.log('');
    return;
  }

  if (action === 'history') {
    const data = await get(`${base}/history?limit=${Number(opt('--limit')) || 20}`);
    if (asJson) return console.log(JSON.stringify(data.history, null, 2));
    for (const h of data.history) {
      console.log(`${h.at}  @${h.actor} (${h.source})  ${h.ok ? '✓' : '✗'} ${h.kind}${h.rowCount !== undefined ? ` · ${h.rowCount} ${L('rows', 'dòng')}` : ''}\n    ${h.sql.replace(/\s+/g, ' ').slice(0, 160)}${h.error ? `\n    ⛔ ${h.error}` : ''}`);
    }
    return;
  }

  if (action === 'query' || action === 'sql') {
    const file = opt('--file');
    let sql = file ? fs.readFileSync(path.resolve(CWD, file), 'utf8') : args.slice(1).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--app' && all[i - 1] !== '--file').join(' ');
    if (!sql.trim() && !process.stdin.isTTY) sql = fs.readFileSync(0, 'utf8');
    if (!sql.trim()) abort(L(`⛔ Missing SQL statement. Example: ${VGIT} db query "SELECT * FROM my_table LIMIT 20"`, `⛔ Thiếu câu lệnh SQL. Ví dụ: ${VGIT} db query "SELECT * FROM ten_bang LIMIT 20"`));
    const resp = await apiFetch(`${base}/query`, { method: 'POST', headers, body: JSON.stringify({ sql, confirm: flag('--yes') }) });
    const data = await resp.json().catch(() => ({}));
    explainAuthError(resp, data);
    if (resp.status === 409 && data.code === 'needs_confirm') {
      console.error(L(`⚠️  This SQL may delete data (${(data.destructive || []).join(', ')}) and cannot be undone.`, `⚠️  SQL này có thể xóa dữ liệu (${(data.destructive || []).join(', ')}) và không hoàn tác được.`));
      console.error(L(`   Double-check it, then run again with --yes to confirm.`, `   Kiểm tra lại, rồi chạy lại với --yes để xác nhận.`));
      process.exit(2);
    }
    if (!resp.ok) {
      if (asJson) console.log(JSON.stringify(data, null, 2));
      else {
        console.error(`⛔ ${data.error ?? resp.statusText}`);
        if (data.hint) console.error(L(`   Hint: ${data.hint}`, `   Gợi ý: ${data.hint}`));
        if (data.position) {
          const before = sql.slice(0, data.position - 1).split('\n');
          console.error(L(`   Position: line ${before.length}, column ${before[before.length - 1].length + 1}`, `   Vị trí: dòng ${before.length}, cột ${before[before.length - 1].length + 1}`));
        }
      }
      process.exit(1);
    }
    if (asJson) return console.log(JSON.stringify({ columns: data.columns, rows: data.rows, rowCount: data.rowCount, truncated: data.truncated, statements: data.statements }, null, 2));
    if (data.columns.length > 0) {
      if (data.rows.length) printTextTable(data.columns.map((c) => c.name), data.rows);
      console.log(L(`\n(${data.rowCount} row(s)${data.truncated ? ', truncated — add LIMIT/WHERE' : ''} · ${data.durationMs} ms)`, `\n(${data.rowCount} dòng${data.truncated ? ', đã cắt bớt — thêm LIMIT/WHERE' : ''} · ${data.durationMs} ms)`));
    } else {
      console.log(`✓ ${data.statements.map((s) => `${s.command}${s.rowCount !== null ? ` ${s.rowCount}` : ''}`).join(', ')} · ${data.durationMs} ms`);
    }
    return;
  }

  console.log(L(`Usage (PostgreSQL database of the current app — schema vgit_<user>_<app>):
  ${VGIT} db tables                     List tables, row counts, columns
  ${VGIT} db schema                     Print CREATE TABLE + how to use window.VibeDB (paste it to your AI)
  ${VGIT} db query "SELECT ..."         Run SQL, print the result as a table (max 1000 rows, 15 seconds)
  ${VGIT} db query --file seed.sql      Run SQL from a file
  ${VGIT} db history                    Log of SQL statements that were run (web + CLI)
Options: --json (print JSON for scripts/agents), --yes (confirm DROP / TRUNCATE / DELETE-UPDATE without WHERE),
         --app <app-name> (another app of yours)`, `Cú pháp (CSDL PostgreSQL của app hiện tại — schema vgit_<user>_<app>):
  ${VGIT} db tables                     Liệt kê bảng, số dòng, cột
  ${VGIT} db schema                     In CREATE TABLE + cách dùng window.VibeDB (dán cho AI)
  ${VGIT} db query "SELECT ..."         Chạy SQL, in kết quả dạng bảng (tối đa 1000 dòng, 15 giây)
  ${VGIT} db query --file seed.sql      Chạy SQL từ file
  ${VGIT} db history                    Nhật ký các lệnh SQL đã chạy (web + CLI)
Tùy chọn: --json (in JSON cho script/agent), --yes (xác nhận DROP / TRUNCATE / DELETE-UPDATE không WHERE),
          --app <ten-app> (app khác của bạn)`));
}

/** Gộp các file .env theo thứ tự ưu tiên của Next.js/Vite (file sau ghi đè file trước). */
function mergedEnvText(det) {
  const order = ['.env', '.env.production', '.env.local', '.env.production.local'].filter((f) => det.envFiles.includes(f));
  return {
    files: order,
    text: order.map((f) => fs.readFileSync(path.join(det.dir, f), 'utf8')).join('\n'),
  };
}

/**
 * App dùng Supabase: các biến cần có trong .env/.env.local (có giá trị) để build & chạy.
 * Trả về tên biến gợi ý còn thiếu (rỗng = đủ, hoặc app không dùng Supabase).
 * Không chặn deploy: app có thể có dữ liệu mẫu khi thiếu key, chỉ cảnh báo cho user.
 */
function missingSupabaseEnv(det) {
  if (!det.usage?.supabase) return [];
  const keys = new Set();
  for (const f of det.envFiles) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(det.dir, f), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (m && m[2].replace(/^["']|["']$/g, '').trim()) keys.add(m[1].toUpperCase());
    }
  }
  const prefix = det.framework === 'next' ? 'NEXT_PUBLIC_' : det.framework === 'vite' ? 'VITE_' : '';
  const missing = [];
  if (![...keys].some((k) => /SUPABASE_URL$/.test(k))) missing.push(`${prefix}SUPABASE_URL`);
  if (![...keys].some((k) => /SUPABASE_(ANON|PUBLISHABLE)(_DEFAULT)?_KEY$|SUPABASE_KEY$/.test(k))) missing.push(`${prefix}SUPABASE_ANON_KEY`);
  return missing;
}

function supabaseEnvWarning(det, missing) {
  const where = det.envFiles.length ? det.envFiles.join(', ') : L('no .env file yet', 'chưa có file .env nào');
  return L(
    `App uses Supabase but is missing ${missing.join(', ')} (${where}). It can still be deployed, but the app will NOT be able to connect to Supabase. ` +
      `Add them to .env.local (from Supabase → Project Settings → API), then run: ${VGIT} deploy --env`,
    `App dùng Supabase nhưng thiếu ${missing.join(', ')} (${where}). Vẫn deploy được, nhưng app sẽ KHÔNG kết nối được Supabase. ` +
      `Thêm vào .env.local (lấy ở Supabase → Project Settings → API) rồi chạy: ${VGIT} deploy --env`,
  );
}

/**
 * vgit deploy — 1 lệnh: nhận diện → (tự nạp .env lên Vault lần đầu) → cài thư viện → build → đóng gói → tải lên → kiểm tra chạy.
 */
function abortTermsRequired(legalUrl) {
  abort(
    L(
      `\n⛔ This account has not accepted the VibeGit Disclaimer (the service is in beta).\n` +
        `   Open the page below, read it and tick to accept, then run the command again:\n   ${legalUrl || 'https://vigebit.com/legal'}\n`,
      `\n⛔ Tài khoản chưa đồng ý Tuyên bố miễn trừ trách nhiệm của VibeGit (dịch vụ đang thử nghiệm).\n` +
        `   Mở trang sau, đọc và đánh dấu đồng ý rồi chạy lại lệnh:\n   ${legalUrl || 'https://vigebit.com/legal'}\n`,
    ),
  );
}

/** Kiểm tra sớm (trước khi build): user đã đồng ý điều khoản chưa. API cũ / mất mạng -> bỏ qua, API vẫn chặn khi push. */
async function ensureTermsAccepted(creds, apiUrl = DEFAULT_API) {
  let d = null;
  try {
    const r = await apiFetch(`${apiUrl.replace(/\/$/, '')}/api/auth/access`, { headers: authHeaders(creds) });
    d = await r.json();
  } catch {
    return;
  }
  if (d?.signedIn && d.termsAccepted === false) abortTermsRequired(d.legalUrl);
}

async function cmdDeploy(args) {
  const creds = readGlobalCredentials();
  if (!creds?.token) {
    abort(L(`\n⛔ Not logged in to VibeGit on this machine. Run:\n  ${VGIT} login --web\nthen run ${VGIT} deploy again\n`, `\n⛔ Chưa đăng nhập VibeGit trên máy này. Chạy:\n  ${VGIT} login --web\nrồi chạy lại ${VGIT} deploy\n`));
  }
  await ensureTermsAccepted(creds);
  const noEnv = args.includes('--no-env');
  const forceEnv = args.includes('--env');
  const commitArgs = args.filter((a) => a !== '--no-env' && a !== '--env');
  if (!commitArgs.includes('-m') && !commitArgs.includes('--message')) {
    commitArgs.push('-m', `Deploy ${new Date().toLocaleString('vi-VN')}`);
  }

  // Build + đóng gói trước (dừng ngay nếu lỗi); xong mới nạp .env & tải lên
  await cmdCommit(commitArgs, { fromDeploy: true });
  const cfg = readConfig();
  const apiUrl = (cfg.apiUrl || DEFAULT_API).replace(/\/$/, '');

  // Lần deploy đầu: nạp .env/.env.local lên Vault (mã hóa) để app chạy được trên VibeGit
  const dirArgIdx = commitArgs.indexOf('--dir');
  const det = detectProject(path.resolve(CWD, dirArgIdx >= 0 ? commitArgs[dirArgIdx + 1] : cfg.targetDir || '.'));
  if (!noEnv && det.envFiles.length) {
    const owner = appOwner(cfg.ownerHandle, creds);
    const envUrl = `${apiUrl}/api/deployments/env/${encodeURIComponent(owner)}/${encodeURIComponent(cfg.projectSlug)}`;
    let existing = [];
    try {
      const r = await apiFetch(envUrl, { headers: authHeaders(creds) });
      const d = await r.json().catch(() => ({}));
      explainAuthError(r, d);
      existing = Array.isArray(d.vars) ? d.vars : [];
    } catch (err) {
      if (err instanceof VgitAbort) throw err; // lỗi đăng nhập/quyền đã được in rõ
      fail(L('upload .env', 'nạp .env'), L(`Could not connect to VibeGit API (${apiUrl}): ${err.message}`, `Không kết nối được VibeGit API (${apiUrl}): ${err.message}`), { det });
    }
    if (existing.length === 0 || forceEnv) {
      const { files, text } = mergedEnvText(det);
      const r = await apiFetch(envUrl, { method: 'PUT', headers: authHeaders(creds, { 'Content-Type': 'application/json' }), body: JSON.stringify({ envText: text }) });
      const d = await r.json().catch(() => ({}));
      explainAuthError(r, d);
      if (!r.ok) fail(L('upload .env', 'nạp .env'), L(`Could not upload environment variables: ${d.error ?? r.statusText}`, `Không nạp được biến môi trường: ${d.error ?? r.statusText}`), { det });
      console.log(L(`🔐 [vgit] Encrypted & uploaded ${d.count ?? '?'} variable(s) from ${files.join(' + ')} to the Vault (values are not packaged into the build).`, `🔐 [vgit] Đã mã hóa & nạp ${d.count ?? '?'} biến từ ${files.join(' + ')} lên Vault (giá trị không đóng gói vào bản build).`));
    } else {
      console.log(L(`🔐 [vgit] Vault already has ${existing.length} variable(s) — keeping them (add --env to reload from ${det.envFiles.join(', ')}).`, `🔐 [vgit] Vault đã có ${existing.length} biến — giữ nguyên (thêm --env để nạp lại từ ${det.envFiles.join(', ')}).`));
    }
  }

  await cmdPush([], { secretScanned: true });

  // Nhắc lại ở cuối (cảnh báo lúc nhận diện dễ bị trôi giữa log build)
  const sbMissing = missingSupabaseEnv(det);
  if (sbMissing.length) {
    console.log(`⚠️  [vgit] ${supabaseEnvWarning(det, sbMissing)}`);
    console.log(L('   Example .env.local:', '   Ví dụ .env.local:'));
    for (const k of sbMissing) console.log(`     ${k}=${/URL$/.test(k) ? L('https://<project-ref>.supabase.co', 'https://<ma-project>.supabase.co') : '<anon-key>'}`);
    console.log('');
  }
}

/**
 * vgit install — cài 1 lần cho máy:
 *  • ~/.vibegit/bin/vgit.cmd (+ thêm vào PATH)  → gõ `vgit ...` ở bất kỳ đâu
 *  • Hook trong PowerShell profile               → gõ `.\vgit.cmd ...` ở bất kỳ thư mục nào (kể cả khi chưa có file)
 *  • vgit.cmd nhỏ trong thư mục hiện tại (nếu là dự án)
 */
const PROFILE_BEGIN = '# >>> VibeGit vgit >>>';
const PROFILE_END = '# <<< VibeGit vgit <<<';
const PROFILE_BLOCK = [
  PROFILE_BEGIN,
  '# Lets you type .\\vgit.cmd (or vgit) in any project folder. Remove this block to uninstall.',
  "if (-not ($global:__vgitPrevCNF) -and $ExecutionContext.InvokeCommand.CommandNotFoundAction -and ($ExecutionContext.InvokeCommand.CommandNotFoundAction.ToString() -notmatch 'vibegit')) {",
  '  $global:__vgitPrevCNF = $ExecutionContext.InvokeCommand.CommandNotFoundAction',
  '}',
  '$ExecutionContext.InvokeCommand.CommandNotFoundAction = {',
  '  param($Name, $EventArgs)',
  "  if ($Name -match '(^|[\\\\/])vgit(\\.cmd)?$') {",
  '    $EventArgs.CommandScriptBlock = { & "$env:USERPROFILE\\.vibegit\\bin\\vgit.cmd" @args }',
  '    $EventArgs.StopSearch = $true',
  '  } elseif ($global:__vgitPrevCNF) { & $global:__vgitPrevCNF $Name $EventArgs }',
  '}',
  PROFILE_END,
].join('\r\n');

function runPowerShell(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' }).trim();
}

function cmdInstall(args) {
  const apiIdx = args.indexOf('--api');
  const api = apiIdx >= 0 ? String(args[apiIdx + 1] ?? '').replace(/\/$/, '') : '';
  fs.mkdirSync(GLOBAL_BIN_DIR, { recursive: true });
  if (api) {
    fs.writeFileSync(GLOBAL_CONFIG_FILE, JSON.stringify({ ...readGlobalConfig(), apiUrl: api }, null, 2), 'utf8');
  }
  const launcherSh = path.join(GLOBAL_BIN_DIR, 'vgit');
  const launcherCmd = IS_WIN ? path.join(GLOBAL_BIN_DIR, 'vgit.cmd') : launcherSh;
  if (IS_WIN) fs.writeFileSync(launcherCmd, `@echo off\r\nnode "${SELF_PATH}" %*\r\n`, 'utf8');
  // Bản sh (macOS/Linux, Git Bash): ưu tiên node trên PATH, không có thì dùng đúng node đã chạy lệnh cài (nvm/GUI)
  const shQuote = (s) => `'${String(s).replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(
    launcherSh,
    [
      '#!/bin/sh',
      '# VibeGit CLI launcher (tạo bởi vgit install)',
      `CLI=${shQuote(SELF_PATH)}`,
      'if command -v node >/dev/null 2>&1; then exec node "$CLI" "$@"; fi',
      `exec ${shQuote(process.execPath)} "$CLI" "$@"`,
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o755 },
  );
  if (!IS_WIN) fs.chmodSync(launcherSh, 0o755); // file cũ không nhận mode khi ghi đè
  console.log(L(`\n✓ [vgit install] vgit command: ${launcherCmd}`, `\n✓ [vgit install] Lệnh vgit: ${launcherCmd}`));
  console.log(L(`  • Runs CLI code from: ${SELF_PATH}`, `  • Chạy mã CLI tại: ${SELF_PATH}`));
  console.log(`  • API: ${api || DEFAULT_API}`);

  if (IS_WIN) {
    try {
      const bin = GLOBAL_BIN_DIR.replace(/'/g, "''");
      const res = runPowerShell(
        `$p=[Environment]::GetEnvironmentVariable('Path','User'); if(-not $p){$p=''}; ` +
          `if(($p -split ';') -contains '${bin}'){'exists'} else {[Environment]::SetEnvironmentVariable('Path', ($p.TrimEnd(';') + ';${bin}').TrimStart(';'), 'User'); 'added'}`,
      );
      console.log(`  • PATH (user): ${res === 'added' ? L('added', 'đã thêm') : L('already present', 'đã có sẵn')} ${GLOBAL_BIN_DIR}`);
    } catch (err) {
      console.log(L(`  ⚠️ Could not update PATH: ${err.message}`, `  ⚠️ Không cập nhật được PATH: ${err.message}`));
    }
    try {
      const docs = runPowerShell("[Environment]::GetFolderPath('MyDocuments')");
      for (const sub of ['WindowsPowerShell', 'PowerShell']) {
        const file = path.join(docs, sub, 'Microsoft.PowerShell_profile.ps1');
        upsertMarkedBlock(file, PROFILE_BLOCK, '\r\n');
        console.log(`  • PowerShell profile: ${file}`);
      }
      try {
        const policy = runPowerShell('Get-ExecutionPolicy');
        if (/Restricted|AllSigned/i.test(policy)) {
          console.log(L(`  ⚠️ ExecutionPolicy = ${policy}: the profile will not be loaded. Run once: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`, `  ⚠️ ExecutionPolicy = ${policy}: profile sẽ không được nạp. Chạy 1 lần: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`));
        }
      } catch {
        // bỏ qua
      }
    } catch (err) {
      console.log(L(`  ⚠️ Could not write the PowerShell profile: ${err.message}`, `  ⚠️ Không ghi được PowerShell profile: ${err.message}`));
    }
    if (['package.json', 'index.html'].some((f) => fs.existsSync(path.join(CWD, f)))) {
      ensureProjectShim();
      console.log(L(`  • Created vgit.cmd in the current folder`, `  • Đã tạo vgit.cmd trong thư mục hiện tại`));
    }
    console.log(L(`\nOpen a NEW PowerShell window, go to any project folder and run:\n  .\\vgit.cmd whoami\n  .\\vgit.cmd deploy\n`, `\nMở cửa sổ PowerShell MỚI, vào thư mục dự án bất kỳ và chạy:\n  .\\vgit.cmd whoami\n  .\\vgit.cmd deploy\n`));
    return;
  }

  const readyNow = installPosixPath(launcherSh, { modifyRc: !args.includes('--no-modify-path') });
  console.log(
    readyNow
      ? L(`\nDone. Go to any project folder and run:\n  vgit whoami\n  vgit deploy\n`, `\nXong. Vào thư mục dự án bất kỳ và chạy:\n  vgit whoami\n  vgit deploy\n`)
      : L(`\nDone. Open a NEW Terminal (or run: export PATH="$HOME/.vibegit/bin:$PATH"), go to your project folder and run:\n  vgit whoami\n  vgit deploy\n`, `\nXong. Mở Terminal MỚI (hoặc chạy: export PATH="$HOME/.vibegit/bin:$PATH"), vào thư mục dự án và chạy:\n  vgit whoami\n  vgit deploy\n`),
  );
}

/**
 * macOS/Linux: thêm ~/.vibegit/bin vào PATH qua file khởi động của shell (zsh, bash, sh, fish),
 * và nếu có thư mục bin cá nhân đã nằm sẵn trên PATH (~/.local/bin, ~/bin) thì tạo symlink để dùng được ngay.
 * Trả về true nếu `vgit` gọi được ngay trong Terminal hiện tại.
 */
function installPosixPath(launcher, { modifyRc = true } = {}) {
  const home = os.homedir();
  const pathDirs = String(process.env.PATH ?? '').split(path.delimiter).map((d) => d.replace(/\/+$/, ''));
  let readyNow = pathDirs.includes(GLOBAL_BIN_DIR);

  if (!readyNow) {
    for (const dir of [path.join(home, '.local', 'bin'), path.join(home, 'bin')]) {
      if (!pathDirs.includes(dir) || !fs.existsSync(dir)) continue;
      const link = path.join(dir, 'vgit');
      try {
        const st = fs.lstatSync(link, { throwIfNoEntry: false });
        if (st && !(st.isSymbolicLink() && fs.readlinkSync(link) === launcher)) {
          console.log(L(`  ⚠️ ${link} already exists (not VibeGit's) — leaving it.`, `  ⚠️ Đã có ${link} (không phải của VibeGit) — giữ nguyên.`));
          continue;
        }
        if (!st) fs.symlinkSync(launcher, link);
        console.log(L(`  • Link: ${link} → ${launcher}`, `  • Liên kết: ${link} → ${launcher}`));
        readyNow = true;
        break;
      } catch (err) {
        console.log(L(`  ⚠️ Could not create link ${link}: ${err.message}`, `  ⚠️ Không tạo được liên kết ${link}: ${err.message}`));
      }
    }
  }

  if (!modifyRc) {
    console.log(L('  • Skipping PATH changes (--no-modify-path). Add it yourself: export PATH="$HOME/.vibegit/bin:$PATH"', '  • Bỏ qua sửa PATH (--no-modify-path). Tự thêm: export PATH="$HOME/.vibegit/bin:$PATH"'));
    return readyNow;
  }

  const shell = path.basename(process.env.SHELL ?? '');
  const exists = (f) => fs.existsSync(path.join(home, f));
  const posixLine = 'case ":$PATH:" in *":$HOME/.vibegit/bin:"*) ;; *) export PATH="$HOME/.vibegit/bin:$PATH" ;; esac';
  const targets = new Set(['.profile']);
  if (shell === 'zsh' || exists('.zshrc') || process.platform === 'darwin') targets.add('.zshrc'); // macOS mặc định zsh
  if (shell === 'bash' || exists('.bashrc')) targets.add('.bashrc');
  // bash trên macOS là login shell → đọc .bash_profile (nếu có thì .profile bị bỏ qua)
  if (exists('.bash_profile') || (shell === 'bash' && process.platform === 'darwin')) targets.add('.bash_profile');

  const blocks = [...targets].map((f) => [path.join(home, f), `${PROFILE_BEGIN}\n# Adds the vgit command to PATH. Remove this block to uninstall.\n${posixLine}\n${PROFILE_END}`]);
  if (shell === 'fish' || exists('.config/fish')) {
    blocks.push([
      path.join(home, '.config', 'fish', 'conf.d', 'vibegit.fish'),
      `${PROFILE_BEGIN}\nif not contains -- $HOME/.vibegit/bin $PATH\n  set -gx PATH $HOME/.vibegit/bin $PATH\nend\n${PROFILE_END}`,
    ]);
  }
  for (const [file, block] of blocks) {
    try {
      upsertMarkedBlock(file, block, '\n');
      console.log(`  • PATH: ${file.replace(home, '~')}`);
    } catch (err) {
      console.log(L(`  ⚠️ Could not write ${file}: ${err.message}`, `  ⚠️ Không ghi được ${file}: ${err.message}`));
    }
  }
  return readyNow;
}

/** Ghi (hoặc thay) khối nằm giữa PROFILE_BEGIN … PROFILE_END ở cuối file, giữ nguyên phần còn lại. */
function upsertMarkedBlock(file, block, eol) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const re = new RegExp(`${esc(PROFILE_BEGIN)}[\\s\\S]*?${esc(PROFILE_END)}\\r?\\n?`);
  const cur = (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').replace(re, '').replace(/\s+$/, '');
  fs.writeFileSync(file, `${cur ? `${cur}${eol}${eol}` : ''}${block}${eol}`, 'utf8');
}

/**
 * vgit ci-deploy — chạy trong GitHub Actions (workflow do VibeGit tạo, nút "Deploy repo này").
 *  1. Xin token OIDC của GitHub (cần permissions: id-token: write) cho audience = gốc API VibeGit.
 *  2. Đổi lấy token build ngắn hạn + project/thư mục đã liên kết + biến môi trường công khai (NEXT_PUBLIC_…).
 *  3. Chạy `vgit init` + `vgit deploy` như trên máy local, đẩy từng dòng log về VibeGit để web hiện tiến trình.
 */
async function cmdCiDeploy() {
  const reqUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const reqToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqToken) {
    abort(L('\n⛔ Missing OIDC permission. The workflow must have:\n  permissions:\n    id-token: write\n    contents: read\n', '\n⛔ Thiếu quyền OIDC. Workflow phải có:\n  permissions:\n    id-token: write\n    contents: read\n'));
  }
  const api = DEFAULT_API.replace(/\/$/, '');
  const audience = new URL(api).origin;
  console.log(L(`🔐 [vgit ci] Requesting a GitHub OIDC token (audience ${audience})…`, `🔐 [vgit ci] Xin token OIDC của GitHub (audience ${audience})…`));
  const oidcRes = await fetch(`${reqUrl}${reqUrl.includes('?') ? '&' : '?'}audience=${encodeURIComponent(audience)}`, {
    headers: { Authorization: `bearer ${reqToken}`, Accept: 'application/json' },
  });
  const oidc = await oidcRes.json().catch(() => ({}));
  if (!oidcRes.ok || !oidc.value) abort(L(`⛔ GitHub did not issue an OIDC token (HTTP ${oidcRes.status}).`, `⛔ GitHub không cấp token OIDC (HTTP ${oidcRes.status}).`));

  const exRes = await apiFetch(`${api}/api/ci/github/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ oidcToken: oidc.value, run: process.env.VIBEGIT_RUN || '' }),
  });
  const ex = await exRes.json().catch(() => ({}));
  if (!exRes.ok || !ex.token) abort(L(`⛔ VibeGit rejected the build machine: ${ex.error || `HTTP ${exRes.status}`}`, `⛔ VibeGit từ chối máy build: ${ex.error || `HTTP ${exRes.status}`}`));
  console.log(L(`✓ [vgit ci] Deploy @${ex.handle}/${ex.project} (folder: ${ex.dir}) — deploy run ${ex.runId}`, `✓ [vgit ci] Deploy @${ex.handle}/${ex.project} (thư mục: ${ex.dir}) — lần deploy ${ex.runId}`));

  const authJson = { Authorization: `Bearer ${ex.token}`, 'Content-Type': 'application/json' };
  let queue = [];
  let phase = 'setup';
  let sending = Promise.resolve();
  const flush = () => {
    if (!queue.length) return sending;
    const lines = queue.splice(0, 400);
    const p = phase;
    sending = sending
      .then(() => apiFetch(`${api}/api/ci/github/runs/${encodeURIComponent(ex.runId)}/events`, { method: 'POST', headers: authJson, body: JSON.stringify({ lines, phase: p }) }))
      .then(() => undefined, () => undefined); // mất vài dòng log không làm hỏng deploy
    return sending;
  };
  const timer = setInterval(flush, 1000);
  const emit = (text, stream = 'out') => {
    (stream === 'err' ? process.stderr : process.stdout).write(`${text}\n`);
    const next = /\[vgit push\]/.test(text) ? 'upload' : /Trạng thái Run|Run status/.test(text) ? 'verify' : phase;
    if (next !== phase) {
      flush(); // gửi các dòng của bước trước kèm đúng bước đó
      phase = next;
    }
    const m = /(?:Mở app|Open app)\s*:\s*(https?:\/\/\S+)/.exec(text);
    if (m) lastAppUrl = m[1];
    queue.push({ text, stream });
    if (queue.length >= 400) flush();
  };

  // Biến công khai (bị nhúng vào bundle khi build) từ Vault → .env.production.local (không ghi đè file sẵn có)
  const targetDir = path.resolve(CWD, ex.dir || '.');
  const envKeys = Object.keys(ex.buildEnv || {});
  if (envKeys.length) {
    const envFile = path.join(targetDir, '.env.production.local');
    if (!fs.existsSync(envFile)) {
      const body = envKeys.map((k) => `${k}=${JSON.stringify(String(ex.buildEnv[k]))}`).join('\n');
      fs.writeFileSync(envFile, `${body}\n`, 'utf8');
      emit(L(`🔐 [vgit ci] Loaded ${envKeys.length} public variable(s) from the Vault for the build step: ${envKeys.join(', ')}`, `🔐 [vgit ci] Nạp ${envKeys.length} biến công khai từ Vault cho bước build: ${envKeys.join(', ')}`));
    }
  }

  const run = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [SELF_PATH, ...args], {
        cwd: CWD,
        env: { ...process.env, CI: '1', VGIT_NO_BROWSER: '1', VIBEGIT_TOKEN: ex.token, VIBEGIT_USER: ex.handle, VIBEGIT_API_URL: api },
      });
      const pipe = (stream, kind) => {
        let buf = '';
        stream.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const parts = buf.split(/\r?\n|\r/);
          buf = parts.pop() ?? '';
          for (const line of parts) emit(line, kind);
        });
        stream.on('end', () => buf && emit(buf, kind));
      };
      pipe(child.stdout, 'out');
      pipe(child.stderr, 'err');
      child.on('close', (code) => resolve(code ?? 1));
      child.on('error', () => resolve(1));
    });

  phase = 'build';
  const message = (process.env.GITHUB_SHA ? `GitHub ${process.env.GITHUB_REF_NAME || ''}@${process.env.GITHUB_SHA.slice(0, 7)}` : 'GitHub Actions deploy').trim();
  let code = await run(['init', ex.handle, ex.project, ex.dir || '.']);
  if (code === 0) code = await run(['deploy', '--dir', ex.dir || '.', '--no-env', '-m', message]);

  clearInterval(timer);
  await flush();
  await sending;
  const logText = fs.existsSync(LAST_ERROR_FILE) ? fs.readFileSync(LAST_ERROR_FILE, 'utf8') : '';
  const appUrl = lastAppUrl;
  await apiFetch(`${api}/api/ci/github/runs/${encodeURIComponent(ex.runId)}/finish`, {
    method: 'POST',
    headers: authJson,
    body: JSON.stringify({ ok: code === 0, appUrl, errorReport: code === 0 ? undefined : logText.slice(0, 8000) }),
  }).catch(() => undefined);
  if (code !== 0) process.exit(code);
}
// =============================================================================
// vgit create — tạo app mới từ mẫu (deploy được ngay bằng `vgit deploy`)
//   vgit create                       danh sách mẫu (hỏi chọn nếu chạy trong terminal)
//   vgit create <mau> [ten-app]       tạo thư mục ten-app/ từ mẫu
//   vgit create <mau> [ten-app] --deploy   tạo xong deploy luôn
// Mẫu nằm ngay trong CLI (1 file, không cần mạng). Nội dung mẫu không dùng backtick / ${} để
// giữ được trong template literal.
// =============================================================================

const TPL_GITIGNORE = `node_modules/
.vgit/
.next/
dist/
.env
.env.*
!.env.example
`;

const TPL_STATIC_README = (title, extra) => `# {{TITLE}}

Created with \`vgit create ${title}\` — static web app (HTML + CSS + JS), zero build step required.

- Public web files live in \`public/\` (only this folder is deployed to Vigebit; README, VIBEGIT.md, etc. stay private).
- Preview locally: open \`public/index.html\` in your browser (VibeDB persistence activates once deployed on Vigebit).
- Deploy: \`vgit deploy\` (or \`npx vigebit deploy\`) → wait for 🟢 RUNNING and open your live URL.
- AI agent guide: \`VIBEGIT.md\`.
${extra}`;

const TPL_BASE_CSS = `*{box-sizing:border-box}
[hidden]{display:none!important}
:root{--bg:#0b1020;--card:#121a33;--line:#24305a;--text:#e8ecf8;--muted:#9aa6c7;--accent:#5b8cff;--accent2:#22c55e;--danger:#ef4444}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text);line-height:1.6}
a{color:var(--accent)}
.wrap{max-width:960px;margin:0 auto;padding:0 20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
.btn{display:inline-block;border:0;border-radius:10px;padding:10px 18px;background:var(--accent);color:#fff;font-weight:600;cursor:pointer;text-decoration:none;font-size:15px}
.btn:disabled{opacity:.6;cursor:wait}
.btn.ghost{background:transparent;border:1px solid var(--line);color:var(--text)}
input,textarea,select{width:100%;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:#0e1530;color:var(--text);font:inherit}
label{display:block;font-size:14px;color:var(--muted);margin:12px 0 6px}
.muted{color:var(--muted)}
.msg{margin-top:12px;font-size:14px}
.msg.ok{color:var(--accent2)}
.msg.err{color:var(--danger)}
footer{padding:32px 0;color:var(--muted);font-size:14px;text-align:center}
`;

/** Mẫu: { title, description, kind: 'static' | 'next', files: { 'duong/dan': 'noi dung' } } — {{TITLE}} / {{SLUG}} được thay khi tạo. */
const CREATE_TEMPLATES = {
  landing: {
    title: 'Landing page',
    description: L('Product landing page: hero, features, USD pricing, and an email sign-up form saved to VibeDB.', 'Trang giới thiệu sản phẩm: hero, tính năng, bảng giá, form nhận email lưu vào VibeDB.'),
    kind: 'static',
    files: {
      'public/index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{TITLE}}</title>
  <meta name="description" content="{{TITLE}} — product landing page">
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <header class="wrap nav">
    <strong class="logo">{{TITLE}}</strong>
    <nav><a href="#features">Features</a><a href="#pricing">Pricing</a><a href="#signup-section" class="btn">Get early access</a></nav>
  </header>

  <section class="wrap hero">
    <h1>Ship faster with <span>{{TITLE}}</span></h1>
    <p class="muted">One clear sentence explaining what your product helps users achieve. Edit this copy in public/index.html.</p>
    <a href="#signup-section" class="btn">Join the waitlist</a>
  </section>

  <section id="features" class="wrap grid">
    <div class="card"><h3>⚡ Fast</h3><p class="muted">Highlight your first core benefit here.</p></div>
    <div class="card"><h3>🔒 Secure</h3><p class="muted">Highlight your second core benefit here.</p></div>
    <div class="card"><h3>📱 Responsive</h3><p class="muted">Highlight your third core benefit here.</p></div>
  </section>

  <section id="pricing" class="wrap">
    <h2>Simple pricing</h2>
    <div class="grid">
      <div class="card"><h3>Starter</h3><p class="price">$0</p><p class="muted">Great for solo builders getting started.</p></div>
      <div class="card featured"><h3>Pro</h3><p class="price">$19<small>/mo</small></p><p class="muted">For growing products and small teams.</p></div>
      <div class="card"><h3>Enterprise</h3><p class="price">Custom</p><p class="muted">Tailored limits and dedicated support.</p></div>
    </div>
  </section>

  <section id="signup-section" class="wrap">
    <div class="card signup">
      <h2>Get notified at launch</h2>
      <form id="signup">
        <label for="email">Email</label>
        <input id="email" name="email" type="email" required placeholder="you@example.com">
        <button class="btn" type="submit">Join waitlist</button>
      </form>
      <div id="signup-msg" class="msg"></div>
    </div>
  </section>

  <footer class="wrap">© {{TITLE}}</footer>
  <script src="app.js"></script>
</body>
</html>
`,
      'public/style.css': `${TPL_BASE_CSS}
.nav{display:flex;align-items:center;justify-content:space-between;padding:20px}
.nav nav{display:flex;gap:18px;align-items:center}
.nav nav a{text-decoration:none;color:var(--text)}
.nav nav a.btn{color:#fff}
.logo{font-size:20px}
.hero{text-align:center;padding:72px 20px}
.hero h1{font-size:clamp(32px,6vw,54px);line-height:1.15;margin:0 0 16px}
.hero h1 span{color:var(--accent)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;margin:32px auto}
.price{font-size:28px;font-weight:700;margin:8px 0}
.price small{font-size:14px;color:var(--muted);font-weight:400}
.featured{border-color:var(--accent)}
.signup{max-width:520px;margin:32px auto}
.signup .btn{margin-top:12px;width:100%}
`,
      'public/app.js': `// Waitlist form: saves signups to the "subscribers" table in VibeDB (auto-created on first write).
// Inspect rows: vgit db query "SELECT * FROM subscribers" or open the app Database tab on Vigebit.
var form = document.getElementById('signup');
var msg = document.getElementById('signup-msg');

form.addEventListener('submit', async function (e) {
  e.preventDefault();
  var email = form.email.value.trim();
  var btn = form.querySelector('button');
  msg.className = 'msg';
  if (!window.VibeDB) {
    msg.className = 'msg err';
    msg.textContent = 'VibeDB is active once deployed on Vigebit (run vgit deploy).';
    return;
  }
  btn.disabled = true;
  try {
    var r = await window.VibeDB.from('subscribers').insert({
      id: crypto.randomUUID(),
      email: email,
      created_at: new Date().toISOString()
    });
    if (r && r.ok === false) throw new Error(r.error || 'Could not save signup');
    form.reset();
    msg.className = 'msg ok';
    msg.textContent = 'Thanks! You are on the list — we will keep you posted.';
  } catch (err) {
    msg.className = 'msg err';
    msg.textContent = 'Error: ' + err.message;
  } finally {
    btn.disabled = false;
  }
});
`,
      'README.md': TPL_STATIC_README('landing', '- Email signups are stored in the `subscribers` table (VibeDB).\n'),
      '.gitignore': TPL_GITIGNORE,
    },
  },

  blog: {
    title: 'Blog',
    description: L('Static blog: post list, post pages, comments saved to VibeDB. Edit posts in posts.js.', 'Blog tĩnh: danh sách bài, trang chi tiết, bình luận lưu vào VibeDB. Bài viết sửa trong posts.js.'),
    kind: 'static',
    files: {
      'public/index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{TITLE}}</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <header class="wrap head"><a href="index.html" class="logo">{{TITLE}}</a><span class="muted">Notes &amp; essays</span></header>
  <main class="wrap" id="list"></main>
  <footer class="wrap">© {{TITLE}}</footer>
  <script src="posts.js"></script>
  <script>
    var list = document.getElementById('list');
    POSTS.slice().sort(function (a, b) { return b.date.localeCompare(a.date); }).forEach(function (p) {
      var a = document.createElement('a');
      a.className = 'card post-item';
      a.href = 'post.html?slug=' + encodeURIComponent(p.slug);
      var h = document.createElement('h2'); h.textContent = p.title;
      var d = document.createElement('div'); d.className = 'muted'; d.textContent = formatDate(p.date);
      var s = document.createElement('p'); s.textContent = p.summary;
      a.append(h, d, s);
      list.append(a);
    });
  </script>
</body>
</html>
`,
      'public/post.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{TITLE}}</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <header class="wrap head"><a href="index.html" class="logo">{{TITLE}}</a><a href="index.html" class="muted">← All posts</a></header>
  <main class="wrap">
    <article id="post" class="card"></article>
    <section class="card comments">
      <h3>Comments</h3>
      <div id="comments"></div>
      <form id="comment-form">
        <label for="c-name">Name</label>
        <input id="c-name" name="name" required maxlength="60">
        <label for="c-body">Comment</label>
        <textarea id="c-body" name="body" required rows="3" maxlength="1000"></textarea>
        <button class="btn" type="submit">Post comment</button>
      </form>
      <div id="comment-msg" class="msg"></div>
    </section>
  </main>
  <footer class="wrap">© {{TITLE}}</footer>
  <script src="posts.js"></script>
  <script src="post.js"></script>
</body>
</html>
`,
      'public/posts.js': `// Blog posts (public/posts.js). Add a post by appending an object with a unique URL-safe slug.
var POSTS = [
  {
    slug: 'welcome',
    title: 'Welcome to {{TITLE}}',
    date: '2026-01-01',
    summary: 'Your first post — overview of this blog and how to publish new entries.',
    html: '<p>This is your starter post. Open <code>public/posts.js</code> to edit or add articles.</p><p>Each post supports comments saved automatically in the <code>comments</code> table on VibeDB.</p>'
  },
  {
    slug: 'deploy-in-one-minute',
    title: 'Deploy your blog in 60 seconds',
    date: '2026-01-02',
    summary: 'Run vgit deploy to get a live HTTPS URL with instant rollbacks.',
    html: '<p>After editing a post, run <code>vgit deploy</code>. Vigebit publishes your update in seconds and keeps previous versions ready for <code>vgit rollback</code>.</p>'
  }
];

function formatDate(iso) {
  var d = new Date(iso);
  return isNaN(d) ? iso : d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });
}
`,
      'public/post.js': `// Post detail page + comments (stored in VibeDB "comments" table, filtered by post_slug).
var slug = new URLSearchParams(location.search).get('slug');
var post = POSTS.find(function (p) { return p.slug === slug; });
var box = document.getElementById('post');

if (!post) {
  box.innerHTML = '<h1>Post not found</h1><p><a href="index.html">Back to home</a></p>';
  document.querySelector('.comments').remove();
} else {
  document.title = post.title;
  box.innerHTML = '<h1></h1><div class="muted"></div><div class="content"></div>';
  box.querySelector('h1').textContent = post.title;
  box.querySelector('.muted').textContent = formatDate(post.date);
  box.querySelector('.content').innerHTML = post.html;
  loadComments();
}

async function loadComments() {
  var list = document.getElementById('comments');
  if (!window.VibeDB) { list.innerHTML = '<p class="muted">Comments load once the app is deployed on Vigebit.</p>'; return; }
  var rows = await window.VibeDB.from('comments').select();
  var mine = rows.filter(function (r) { return r.post_slug === slug; }).reverse();
  list.innerHTML = mine.length ? '' : '<p class="muted">No comments yet.</p>';
  mine.forEach(function (c) {
    var div = document.createElement('div');
    div.className = 'comment';
    var b = document.createElement('strong'); b.textContent = c.name;
    var t = document.createElement('span'); t.className = 'muted'; t.textContent = ' · ' + formatDate(c.created_at);
    var p = document.createElement('p'); p.textContent = c.body;
    div.append(b, t, p);
    list.append(div);
  });
}

var form = document.getElementById('comment-form');
if (form) form.addEventListener('submit', async function (e) {
  e.preventDefault();
  var msg = document.getElementById('comment-msg');
  if (!window.VibeDB) { msg.className = 'msg err'; msg.textContent = 'Comments work once deployed on Vigebit.'; return; }
  var btn = form.querySelector('button');
  btn.disabled = true;
  try {
    var r = await window.VibeDB.from('comments').insert({
      id: crypto.randomUUID(),
      post_slug: slug,
      name: form.name.value.trim(),
      body: form.body.value.trim(),
      created_at: new Date().toISOString()
    });
    if (r && r.ok === false) throw new Error(r.error || 'Could not post comment');
    form.reset();
    msg.className = 'msg ok';
    msg.textContent = 'Comment posted.';
    loadComments();
  } catch (err) {
    msg.className = 'msg err';
    msg.textContent = 'Error: ' + err.message;
  } finally {
    btn.disabled = false;
  }
});
`,
      'public/style.css': `${TPL_BASE_CSS}
.wrap{max-width:760px}
.head{display:flex;align-items:baseline;justify-content:space-between;padding:28px 20px}
.logo{font-size:22px;font-weight:700;color:var(--text);text-decoration:none}
.post-item{display:block;margin-bottom:16px;text-decoration:none;color:var(--text)}
.post-item:hover{border-color:var(--accent)}
.post-item h2{margin:0 0 4px}
article h1{margin-top:0}
.content{font-size:17px}
.content code{background:#0e1530;padding:2px 6px;border-radius:6px}
.comments{margin-top:20px}
.comment{border-top:1px solid var(--line);padding:10px 0}
.comment p{margin:4px 0 0}
.comments .btn{margin-top:12px}
`,
      'README.md': TPL_STATIC_README('blog', '- Posts: edit `public/posts.js`. Comments are stored in the `comments` table (VibeDB).\n'),
      '.gitignore': TPL_GITIGNORE,
    },
  },

  crud: {
    title: L('Data manager (CRUD)', 'Quản lý dữ liệu (CRUD)'),
    description: L('Task manager app: add, edit, mark done, delete, filter — data stored in VibeDB.', 'App quản lý công việc: thêm, sửa, đánh dấu xong, xóa, lọc — dữ liệu lưu ở VibeDB.'),
    kind: 'static',
    files: {
      'public/index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{TITLE}}</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <main class="wrap">
    <h1>{{TITLE}}</h1>
    <p class="muted">Tasks are stored in the <code>tasks</code> table on VibeDB.</p>

    <form id="task-form" class="card">
      <input type="hidden" name="id">
      <div class="row">
        <div class="grow"><label for="title">Task</label><input id="title" name="title" required maxlength="200" placeholder="e.g. Ship v1.0 release"></div>
        <div><label for="priority">Priority</label>
          <select id="priority" name="priority"><option value="high">High</option><option value="medium" selected>Medium</option><option value="low">Low</option></select></div>
        <div><label for="due">Due date</label><input id="due" name="due" type="date"></div>
      </div>
      <div class="actions">
        <button class="btn" type="submit" id="save">Add task</button>
        <button class="btn ghost" type="button" id="cancel" hidden>Cancel edit</button>
      </div>
      <div id="form-msg" class="msg"></div>
    </form>

    <div class="toolbar">
      <input id="search" placeholder="Search tasks…">
      <select id="filter"><option value="all">All</option><option value="open">Open</option><option value="done">Completed</option></select>
    </div>
    <ul id="tasks" class="tasks"></ul>
    <p id="empty" class="muted" hidden>No tasks yet.</p>
  </main>
  <script src="app.js"></script>
</body>
</html>
`,
      'public/app.js': `// CRUD with window.VibeDB (auto-injected when deployed on Vigebit).
//   select() reads rows · insert(row) adds · delete(id) removes · edit = delete(id) then insert with same id
var db = window.VibeDB;
var tasks = [];
var form = document.getElementById('task-form');
var msg = document.getElementById('form-msg');
var PRIORITY = { high: 'High', medium: 'Medium', low: 'Low', cao: 'High', vua: 'Medium', thap: 'Low' };

function show(text, ok) { msg.className = 'msg ' + (ok ? 'ok' : 'err'); msg.textContent = text; }

async function load() {
  if (!db) { show('VibeDB is active once deployed on Vigebit (run vgit deploy).', false); return; }
  tasks = await window.VibeDB.from('tasks').select();
  render();
}

function render() {
  var q = document.getElementById('search').value.trim().toLowerCase();
  var f = document.getElementById('filter').value;
  var list = document.getElementById('tasks');
  list.innerHTML = '';
  var shown = tasks.filter(function (t) {
    if (f === 'open' && t.done) return false;
    if (f === 'done' && !t.done) return false;
    return !q || String(t.title).toLowerCase().includes(q);
  });
  document.getElementById('empty').hidden = shown.length > 0;
  shown.forEach(function (t) {
    var li = document.createElement('li');
    li.className = 'card task' + (t.done ? ' done' : '');
    var check = document.createElement('input');
    check.type = 'checkbox'; check.checked = !!t.done;
    check.onchange = function () { save(Object.assign({}, t, { done: check.checked })); };
    var body = document.createElement('div'); body.className = 'grow';
    var title = document.createElement('div'); title.className = 'title'; title.textContent = t.title;
    var meta = document.createElement('div'); meta.className = 'muted small';
    meta.textContent = 'Priority: ' + (PRIORITY[t.priority] || t.priority) + (t.due ? ' · Due: ' + new Date(t.due).toLocaleDateString('en-US') : '');
    body.append(title, meta);
    var edit = document.createElement('button'); edit.className = 'btn ghost'; edit.textContent = 'Edit';
    edit.onclick = function () { startEdit(t); };
    var del = document.createElement('button'); del.className = 'btn ghost danger'; del.textContent = 'Delete';
    del.onclick = function () { remove(t); };
    li.append(check, body, edit, del);
    list.append(li);
  });
}

async function save(row) {
  if (tasks.some(function (t) { return t.id === row.id; })) await window.VibeDB.from('tasks').delete(row.id);
  var r = await window.VibeDB.from('tasks').insert(row);
  if (r && r.ok === false) throw new Error(r.error || 'Could not save task');
  await load();
}

async function remove(t) {
  if (!confirm('Delete "' + t.title + '"?')) return;
  await window.VibeDB.from('tasks').delete(t.id);
  await load();
}

function startEdit(t) {
  form.id.value = t.id;
  form.title.value = t.title;
  form.priority.value = t.priority || 'medium';
  form.due.value = t.due || '';
  document.getElementById('save').textContent = 'Save changes';
  document.getElementById('cancel').hidden = false;
  form.title.focus();
}

function resetForm() {
  form.reset();
  form.id.value = '';
  document.getElementById('save').textContent = 'Add task';
  document.getElementById('cancel').hidden = true;
}

form.addEventListener('submit', async function (e) {
  e.preventDefault();
  if (!db) return show('VibeDB is active once deployed on Vigebit.', false);
  var old = tasks.find(function (t) { return t.id === form.id.value; });
  var btn = document.getElementById('save');
  btn.disabled = true;
  try {
    await save({
      id: form.id.value || crypto.randomUUID(),
      title: form.title.value.trim(),
      priority: form.priority.value,
      due: form.due.value || null,
      done: old ? !!old.done : false,
      created_at: old ? old.created_at : new Date().toISOString()
    });
    show(old ? 'Task updated.' : 'Task added.', true);
    resetForm();
  } catch (err) {
    show('Error: ' + err.message, false);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('cancel').onclick = resetForm;
document.getElementById('search').oninput = render;
document.getElementById('filter').onchange = render;
load();
`,
      'public/style.css': `${TPL_BASE_CSS}
.wrap{max-width:820px;padding-top:32px;padding-bottom:32px}
code{background:#0e1530;padding:2px 6px;border-radius:6px}
.row{display:flex;gap:12px;flex-wrap:wrap}
.row>div{min-width:140px}
.grow{flex:1}
.actions{display:flex;gap:8px;margin-top:14px}
.toolbar{display:flex;gap:12px;margin:20px 0 12px}
.toolbar select{max-width:160px}
.tasks{list-style:none;padding:0;margin:0;display:grid;gap:10px}
.task{display:flex;align-items:center;gap:12px;padding:14px 16px}
.task input[type=checkbox]{width:20px;height:20px}
.task .title{font-weight:600}
.task.done .title{text-decoration:line-through;color:var(--muted)}
.small{font-size:13px}
.btn.danger{color:var(--danger);border-color:#5b2330}
`,
      'README.md': TPL_STATIC_README('crud', '- Data: `tasks` table (VibeDB). Restrict writes to app owner: `vgit env set VIBEDB_POLICY=read-only`.\n'),
      '.gitignore': TPL_GITIGNORE,
    },
  },

  form: {
    title: L('Form + file upload', 'Form + tải file'),
    description: L('Sign-up / application form with file upload (VibeFiles) — details stored in VibeDB, files stored privately.', 'Form đăng ký/nộp hồ sơ kèm tải file (VibeFiles) — thông tin lưu ở VibeDB, file lưu riêng tư.'),
    kind: 'static',
    files: {
      'public/index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{TITLE}}</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <main class="wrap">
    <div class="card">
      <h1>{{TITLE}}</h1>
      <p class="muted">Fill out your details and attach a file (PDF, Word, or image — up to 10 MB).</p>
      <form id="apply">
        <label for="name">Full name</label>
        <input id="name" name="name" required maxlength="100">
        <label for="email">Email</label>
        <input id="email" name="email" type="email" required>
        <label for="phone">Phone number</label>
        <input id="phone" name="phone" type="tel" maxlength="20">
        <label for="message">Notes</label>
        <textarea id="message" name="message" rows="3" maxlength="1000"></textarea>
        <label for="file">Attachment</label>
        <input id="file" name="file" type="file" accept=".pdf,.doc,.docx,.png,.jpg,.jpeg,.webp">
        <button class="btn" type="submit">Submit</button>
      </form>
      <div id="msg" class="msg"></div>
    </div>
  </main>
  <script src="app.js"></script>
</body>
</html>
`,
      'public/app.js': `// Form + VibeFiles:
//  1. Uploads attachment privately via VibeDB.files.upload (server validates file type & scans uploads)
//  2. Saves submission metadata to the "submissions" table in VibeDB with file_id + file_name only
var MAX_MB = 10;
var form = document.getElementById('apply');
var msg = document.getElementById('msg');

function show(text, ok) { msg.className = 'msg ' + (ok ? 'ok' : 'err'); msg.textContent = text; }

form.addEventListener('submit', async function (e) {
  e.preventDefault();
  if (!window.VibeDB) return show('Submissions work once deployed on Vigebit (run vgit deploy).', false);
  var file = form.file.files[0];
  if (file && file.size > MAX_MB * 1024 * 1024) return show('File exceeds ' + MAX_MB + ' MB limit.', false);
  var btn = form.querySelector('button');
  btn.disabled = true;
  try {
    var uploaded = null;
    if (file) {
      show('Uploading attachment…', true);
      uploaded = await window.VibeDB.files.upload(file);
    }
    var r = await window.VibeDB.from('submissions').insert({
      id: crypto.randomUUID(),
      name: form.name.value.trim(),
      email: form.email.value.trim(),
      phone: form.phone.value.trim(),
      message: form.message.value.trim(),
      file_id: uploaded ? uploaded.file.id : null,
      file_name: uploaded ? uploaded.file.name : null,
      created_at: new Date().toISOString()
    });
    if (r && r.ok === false) throw new Error(r.error || 'Could not save submission');
    form.reset();
    show('Submitted successfully. Thank you!', true);
  } catch (err) {
    show('Error: ' + err.message, false);
  } finally {
    btn.disabled = false;
  }
});
`,
      'public/style.css': `${TPL_BASE_CSS}
.wrap{max-width:560px;padding-top:40px;padding-bottom:40px}
h1{margin-top:0}
input[type=file]{padding:8px}
form .btn{margin-top:18px;width:100%}
`,
      'README.md': TPL_STATIC_README(
        'form',
        '- Submissions: `submissions` table (VibeDB). Attachments: private VibeFiles storage.\n- Allow unauthenticated form submissions: `vgit env set VIBEDB_POLICY=public` (default is `read-only`).\n',
      ),
      '.gitignore': TPL_GITIGNORE,
    },
  },

  nextjs: {
    title: 'Next.js',
    description: L('Next.js (App Router, output standalone): home page + API route /api/hello. Needs a build (vgit deploy installs dependencies and builds for you).', 'Next.js (App Router, output standalone): trang chủ + API route /api/hello. Cần build (vgit deploy tự cài thư viện và build).'),
    kind: 'next',
    files: {
      'package.json': `{
  "name": "{{SLUG}}",
  "version": "0.1.0",
  "private": true,
  "scripts": {
    "dev": "next dev",
    "build": "next build",
    "start": "next start"
  },
  "dependencies": {
    "next": "^15.3.0",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  }
}
`,
      'next.config.mjs': `/** @type {import('next').NextConfig} */
const nextConfig = {
  // Vigebit runs Next.js standalone builds (.next/standalone/server.js)
  output: 'standalone',
  images: { unoptimized: true },
};

export default nextConfig;
`,
      'app/layout.js': `import './globals.css';

export const metadata = {
  title: '{{TITLE}}',
  description: '{{TITLE}} — Next.js deployed on Vigebit',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
      'app/page.js': `import Clock from './clock';

// Uncomment if this page reads live data (API/DB) at request time instead of build time:
// export const dynamic = 'force-dynamic';

export default function Home() {
  return (
    <main className="wrap">
      <h1>{'{{TITLE}}'}</h1>
      <p className="muted">Next.js (App Router) running on Vigebit. Edit this page in app/page.js.</p>
      <div className="card">
        <h2>API route</h2>
        <p>
          <a href="/api/hello">/api/hello</a> returns server JSON (app/api/hello/route.js). Store secrets with{' '}
          <code>vgit env set KEY=value</code> and read <code>process.env.KEY</code> in server code.
        </p>
        <Clock />
      </div>
    </main>
  );
}
`,
      'app/clock.js': `'use client';

import { useEffect, useState } from 'react';

export default function Clock() {
  const [data, setData] = useState(null);
  useEffect(() => {
    fetch('/api/hello').then((r) => r.json()).then(setData).catch(() => setData({ error: true }));
  }, []);
  if (!data) return <p className="muted">Calling /api/hello…</p>;
  if (data.error) return <p className="muted">Could not reach /api/hello.</p>;
  return <p>Server responded: <strong>{data.message}</strong> at {new Date(data.time).toLocaleTimeString('en-US')}</p>;
}
`,
      'app/api/hello/route.js': `export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json({ message: 'Hello from {{TITLE}}', time: new Date().toISOString() });
}
`,
      'app/globals.css': `*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#0b1020;color:#e8ecf8;line-height:1.6}
a{color:#5b8cff}
code{background:#0e1530;padding:2px 6px;border-radius:6px}
.wrap{max-width:760px;margin:0 auto;padding:48px 20px}
.muted{color:#9aa6c7}
.card{background:#121a33;border:1px solid #24305a;border-radius:14px;padding:20px}
.card h2{margin-top:0}
`,
      'README.md': `# {{TITLE}}

Created with \`vgit create nextjs\` — Next.js App Router, \`output: 'standalone'\`.

- Run locally: \`npm install\` then \`npm run dev\` → http://localhost:3000
- Deploy: \`vgit deploy\` (or \`npx vigebit deploy\`) — builds locally (0 server build minutes) and publishes live on Vigebit.
- Secrets: \`vgit env set KEY=value\` → read \`process.env.KEY\` in server code (never use \`NEXT_PUBLIC_\` for secrets).
- AI agent guide: \`VIBEGIT.md\`.
`,
      '.gitignore': TPL_GITIGNORE,
    },
  },
};

const CREATE_TEMPLATE_ALIASES = { next: 'nextjs', 'next.js': 'nextjs', landingpage: 'landing', 'landing-page': 'landing', todo: 'crud', upload: 'form' };

function resolveTemplateName(name) {
  const k = String(name ?? '').trim().toLowerCase();
  return CREATE_TEMPLATES[k] ? k : CREATE_TEMPLATE_ALIASES[k] ?? null;
}

function slugifyAppName(name) {
  return String(name ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

function titleFromSlug(slug) {
  return slug.split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ') || 'My App';
}

/** Thư mục được coi là trống: không có gì, hoặc chỉ có .git / .vgit / file ẩn của editor. */
function dirIsEmptyForCreate(dir) {
  if (!fs.existsSync(dir)) return true;
  return fs.readdirSync(dir).every((f) => ['.git', '.vgit', '.DS_Store', '.idea', '.vscode', 'vgit.cmd'].includes(f));
}

/**
 * Ghi file mẫu vào thư mục đích. Trả { dir, slug, files }. Ném McpToolError/VgitAbort khi thư mục đã có dự án.
 * Dùng chung cho `vgit create` và tool MCP `vibegit_create`.
 */
function writeTemplate(templateName, targetDir, { title } = {}) {
  const key = resolveTemplateName(templateName);
  if (!key) throw Object.assign(new Error(L(`No template "${templateName}". Available templates: ${Object.keys(CREATE_TEMPLATES).join(', ')}`, `Không có mẫu "${templateName}". Mẫu có sẵn: ${Object.keys(CREATE_TEMPLATES).join(', ')}`)), { code: 'NO_TEMPLATE' });
  const dir = path.resolve(targetDir);
  if (!dirIsEmptyForCreate(dir)) {
    throw new Error(L(`Folder ${dir} already has files — pick another app name or create it in an empty folder.`, `Thư mục ${dir} đã có file — chọn tên app khác hoặc tạo trong thư mục trống.`));
  }
  const slug = slugifyAppName(path.basename(dir)) || 'my-app';
  const appTitle = String(title || '').trim().slice(0, 80) || titleFromSlug(slug);
  // Tiêu đề nằm trong HTML/JSX: bỏ ký tự đặc biệt của HTML/JS
  const safeTitle = appTitle.replace(/<[^>]*>/g, '').replace(/[<>&"'`\\{}$]/g, '').trim() || titleFromSlug(slug);
  const tpl = CREATE_TEMPLATES[key];
  const written = [];
  for (const [rel, content] of Object.entries(tpl.files)) {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content.replaceAll('{{TITLE}}', safeTitle).replaceAll('{{SLUG}}', slug), 'utf8');
    written.push(rel);
  }
  writeTemplatePolicyEnv(dir, written);
  return { key, dir, slug, title: safeTitle, files: written, kind: tpl.kind };
}

/**
 * App mới trên VibeGit mặc định VIBEDB_POLICY=read-only / VIBEFILES_UPLOAD=owner (khách không ghi được).
 * Mẫu có form cho khách gửi (insert / tải file) → ghi .env mở quyền đó; `vgit deploy` lần đầu nạp .env lên .vault.
 */
function writeTemplatePolicyEnv(dir, written) {
  const envFile = path.join(dir, '.env');
  if (fs.existsSync(envFile)) return;
  let writes = false;
  let uploads = false;
  for (const rel of written) {
    if (!/\.(html?|m?js|jsx|tsx?)$/i.test(rel)) continue;
    let text = '';
    try {
      text = fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8');
    } catch {
      continue;
    }
    if (/VibeDB[\s\S]{0,80}\.(?:insert|delete)\s*\(/.test(text)) writes = true;
    if (/\bfiles\s*\.\s*upload\s*\(/.test(text)) uploads = true;
  }
  if (!writes && !uploads) return;
  const lines = [
    '# Cấu hình quyền của app trên VibeGit (không phải secret). `vgit deploy` lần đầu nạp file này lên .vault.',
    '# Mẫu này có form cho khách gửi dữ liệu nên mở quyền ghi cho mọi người (mặc định app mới: chỉ chủ app ghi).',
    '# Chỉ bạn được sửa dữ liệu: vgit env set VIBEDB_POLICY=read-only',
  ];
  if (writes) lines.push('VIBEDB_POLICY=public');
  if (uploads) lines.push('VIBEFILES_UPLOAD=public');
  fs.writeFileSync(envFile, `${lines.join('\n')}\n`, 'utf8');
  written.push('.env');
}

/** Thư viện mẫu web trên VibeGit (GET /cli/templates). Không có mạng → null (chỉ dùng 5 mẫu cơ bản). */
async function fetchTemplateCatalog(lang = CLI_LANG) {
  try {
    const r = await apiFetch(`${DEFAULT_API}/cli/templates?lang=${lang}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    return Array.isArray(j?.templates) ? { categories: j.categories ?? [], templates: j.templates } : null;
  } catch {
    return null;
  }
}

/** Tải 1 mẫu từ thư viện (GET /cli/templates/:key) và ghi ra thư mục đích. `lang`: bản tiếng Anh / tiếng Việt của mẫu. */
async function writeRemoteTemplate(key, targetDir, lang = CLI_LANG) {
  const k = String(key ?? '').trim().toLowerCase();
  const noTemplate = (name) => Object.assign(new Error(L(`No template "${name}".`, `Không có mẫu "${name}".`)), { code: 'NO_TEMPLATE' });
  if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(k)) throw noTemplate(key);
  const dir = path.resolve(targetDir);
  if (!dirIsEmptyForCreate(dir)) throw new Error(L(`Folder ${dir} already has files — pick another app name or create it in an empty folder.`, `Thư mục ${dir} đã có file — chọn tên app khác hoặc tạo trong thư mục trống.`));
  let r;
  try {
    r = await apiFetch(`${DEFAULT_API}/cli/templates/${k}?lang=${lang === 'vi' ? 'vi' : 'en'}`, { signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new Error(L(`Could not connect to ${DEFAULT_API} to download template "${k}". The 5 basic templates work offline: ${Object.keys(CREATE_TEMPLATES).join(', ')}`, `Không kết nối được ${DEFAULT_API} để tải mẫu "${k}". 5 mẫu cơ bản dùng được khi không có mạng: ${Object.keys(CREATE_TEMPLATES).join(', ')}`));
  }
  if (r.status === 404) throw noTemplate(k);
  if (!r.ok) throw new Error(L(`Could not download template "${k}" (HTTP ${r.status}).`, `Không tải được mẫu "${k}" (HTTP ${r.status}).`));
  const j = await r.json();
  const written = [];
  for (const f of j.files ?? []) {
    const rel = String(f.path ?? '');
    if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.split('/').some((p) => p === '..' || p === '')) continue;
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(String(f.content ?? ''), f.encoding === 'base64' ? 'base64' : 'utf8'));
    written.push(rel);
  }
  if (!written.length) throw new Error(L(`Template "${k}" has no files.`, `Mẫu "${k}" không có file.`));
  writeTemplatePolicyEnv(dir, written);
  const slug = slugifyAppName(path.basename(dir)) || 'my-app';
  return { key: k, dir, slug, title: j.template?.title ?? k, files: written, kind: 'static', previewUrl: j.template?.previewUrl, lang: j.template?.lang ?? 'vi' };
}

/** Mẫu cơ bản có sẵn trong CLI → ghi ngay; còn lại tải từ thư viện mẫu. */
async function createFromTemplate(name, targetDir, opts = {}) {
  return resolveTemplateName(name) ? writeTemplate(name, targetDir, opts) : writeRemoteTemplate(name, targetDir, opts.lang);
}

const CATEGORY_TITLES = L({ 'doanh-nghiep': 'Business', 'ban-hang': 'Sales', 'ca-nhan': 'Personal', 'dich-vu': 'Services' }, { 'doanh-nghiep': 'Doanh nghiệp', 'ban-hang': 'Bán hàng', 'ca-nhan': 'Cá nhân', 'dich-vu': 'Dịch vụ' });

/** In danh sách mẫu (cơ bản + thư viện), trả mảng key theo đúng số thứ tự đã in. */
function printTemplateList(catalog) {
  const keys = [];
  const line = (k, title, desc) => {
    keys.push(k);
    console.log(`  ${String(keys.length).padStart(2)}. ${k.padEnd(20)} ${title}${desc ? ` — ${desc}` : ''}`);
  };
  console.log(L('\nBasic (built in, work offline):', '\nCơ bản (có sẵn, dùng được khi không có mạng):'));
  for (const [k, t] of Object.entries(CREATE_TEMPLATES)) line(k, t.title, t.description);
  if (catalog?.templates?.length) {
    const groups = new Map();
    for (const t of catalog.templates) {
      if (!groups.has(t.category)) groups.set(t.category, []);
      groups.get(t.category).push(t);
    }
    for (const [cat, items] of groups) {
      const ct = catalog.categories?.find((c) => c.id === cat)?.title ?? CATEGORY_TITLES[cat] ?? cat;
      console.log(`\n${ct}:`);
      for (const t of items) line(t.key, t.title, '');
    }
    const preview = catalog.templates[0]?.previewUrl;
    if (preview) console.log(L(`\nPreview: ${preview.replace(/[^/]+\/$/, '')}<key>/`, `\nXem thử: ${preview.replace(/[^/]+\/$/, '')}<key>/`));
  } else {
    console.log(L('\n(Could not load the web template library — check your network to see 10 more templates.)', '\n(Không tải được thư viện mẫu web — kiểm tra mạng để xem thêm 10 mẫu.)'));
  }
  return keys;
}

async function cmdCreate(args) {
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const pos = [];
  let title = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--title' && args[i + 1]) {
      title = args[++i];
    } else if (!args[i].startsWith('--')) pos.push(args[i]);
  }
  let [tplName, appName] = pos;

  if (!tplName) {
    const keys = printTemplateList(await fetchTemplateCatalog());
    if (!process.stdin.isTTY) {
      console.log(L(`\nUsage: ${VGIT} create <template> [app-name] [--deploy]   (e.g. ${VGIT} create landing my-shop)\n`, `\nDùng: ${VGIT} create <mau> [ten-app] [--deploy]   (vd: ${VGIT} create landing shop-cua-toi)\n`));
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ans = (await rl.question(L(`\nPick a template (1-${keys.length}): `, `\nChọn mẫu (1-${keys.length}): `))).trim();
    tplName = keys[Number(ans) - 1] ?? ans;
    if (!appName) appName = (await rl.question(L(`App name (lowercase, no accents) [my-${resolveTemplateName(tplName) ?? tplName}]: `, `Tên app (chữ thường, không dấu) [my-${resolveTemplateName(tplName) ?? tplName}]: `))).trim();
    rl.close();
  }

  const key = resolveTemplateName(tplName) ?? String(tplName).trim().toLowerCase();
  const inPlace = appName === '.';
  const slug = inPlace ? slugifyAppName(path.basename(CWD)) : slugifyAppName(appName || `my-${key}`);
  if (!slug) abort(L('⛔ The app name must contain letters or digits (a-z, 0-9, -).', '⛔ Tên app phải có chữ hoặc số (a-z, 0-9, dấu -).'));
  const target = inPlace ? CWD : path.join(CWD, slug);

  let res;
  try {
    const typedTitle = !inPlace && appName && slugifyAppName(appName) !== appName ? appName : '';
    res = await createFromTemplate(key, target, { title: title || typedTitle });
  } catch (err) {
    if (err.code === 'NO_TEMPLATE') printTemplateList(await fetchTemplateCatalog());
    abort(`\n⛔ ${err.message}`);
  }
  console.log(L(`\n✨ [vgit create] Created "${res.title}" from template ${key} → ${res.dir}`, `\n✨ [vgit create] Đã tạo "${res.title}" từ mẫu ${key} → ${res.dir}`));
  for (const f of res.files) console.log(`   + ${f}`);

  // Hướng dẫn cho AI agent (VIBEGIT.md, AGENTS.md, CLAUDE.md) — không có mạng thì bỏ qua
  try {
    const ai = await writeAiGuide(res.dir);
    if (ai) console.log(L('   + VIBEGIT.md, AGENTS.md, CLAUDE.md (guide for AI agents)', '   + VIBEGIT.md, AGENTS.md, CLAUDE.md (hướng dẫn cho AI agent)'));
  } catch {
    console.log(L(`   (could not write the AI guide — run ${VGIT} ai in the app folder when online)`, `   (chưa ghi được hướng dẫn AI — chạy ${VGIT} ai trong thư mục app khi có mạng)`));
  }

  if (flags.has('--deploy')) {
    console.log(L(`\n🚀 [vgit create] Deploying now…\n`, `\n🚀 [vgit create] Deploy ngay…\n`));
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [SELF_PATH, 'deploy', '-m', L(`Created from template ${key}`, `Tạo từ mẫu ${key}`)], { cwd: res.dir, stdio: 'inherit' });
      child.on('exit', (c) => resolve(c ?? 1));
      child.on('error', () => resolve(1));
    });
    if (code !== 0) process.exitCode = code;
    return;
  }

  console.log(L('\nNext:', '\nTiếp theo:'));
  if (!inPlace) console.log(`  cd ${slug}`);
  console.log(`  ${VGIT} deploy${res.kind === 'next' ? L('            (installs dependencies + builds, first time ~1 minute)', '            (tự cài thư viện + build, lần đầu ~1 phút)') : ''}`);
  console.log(res.kind === 'next' ? L('  (run locally: npm install && npm run dev)', '  (chạy thử trên máy: npm install && npm run dev)') : L('  (web code in public/ — preview: open public/index.html; VibeDB only works when running on VibeGit)', '  (mã web trong public/ — xem thử: mở public/index.html; VibeDB chỉ có khi chạy trên VibeGit)'));
  if (res.previewUrl) console.log(L(`  Template preview: ${res.previewUrl}`, `  Bản xem thử của mẫu: ${res.previewUrl}`));
  console.log('');
}

// =============================================================================
// vgit migrate --from vercel — 1-command migration from Vercel (+ Supabase/Neon) to Vigebit
//   vgit migrate --from vercel [dir] [--name <slug>] [--dry-run] [--push-env] [--deploy]
// Zero-Leak: NEVER prints or writes raw secret values to console or .vgit/migration-report.md.
// =============================================================================

const VERCEL_INTERNAL_ENV_RE = /^(VERCEL($|_)|NEXT_PUBLIC_VERCEL_|TURBO_|NX_)/i;
const VERCEL_SDK_GUIDES = [
  { pkg: '@vercel/postgres', advice: 'Replace with standard `pg` + `DATABASE_URL` (Vigebit PostgreSQL or Neon/Supabase).' },
  { pkg: '@vercel/blob', advice: 'Replace with Vigebit VibeFiles (`/__vibegit/db.js` or `/api/files`) or S3/R2.' },
  { pkg: '@vercel/kv', advice: 'Replace with PostgreSQL / VibeDB or Upstash Redis over HTTPS.' },
  { pkg: '@vercel/edge-config', advice: 'Replace with `.vault` env vars (`vgit env set`) or a DB config table.' },
  { pkg: '@vercel/analytics', advice: 'Optional: remove Vercel Analytics or configure your own analytics in Vigebit.' },
  { pkg: '@vercel/speed-insights', advice: 'Optional: remove Vercel Speed Insights when leaving Vercel.' },
];

function parseSimpleDotEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf('=');
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = cleaned.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/**
 * Quét & chuyển đổi dự án Vercel/Next.js sang chuẩn chạy trên Vigebit (dùng chung cho CLI & MCP).
 * Không bao giờ ghi hoặc in giá trị bí mật (Zero-Leak).
 */
function runVercelMigration(targetDir, opts = {}) {
  const dir = path.resolve(targetDir || CWD);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(L(`Folder does not exist: ${dir}`, `Thư mục không tồn tại: ${dir}`));
  }

  const dryRun = Boolean(opts.dryRun);
  const det = detectProject(dir);
  const pkgPath = path.join(dir, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
  const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };

  // 1. Project name / slug (.vercel/project.json -> --name -> package.json -> folder name)
  let vercelProjectName = '';
  const vercelProjectFile = path.join(dir, '.vercel', 'project.json');
  if (fs.existsSync(vercelProjectFile)) {
    try {
      const vp = JSON.parse(fs.readFileSync(vercelProjectFile, 'utf8'));
      if (vp?.projectName) vercelProjectName = String(vp.projectName);
    } catch {
      // ignore malformed .vercel/project.json
    }
  }
  const slug = slugifyAppName(opts.name || vercelProjectName || pkg.name || path.basename(dir)) || 'my-app';

  // 2. Inspect vercel.json
  const vercelJsonPath = path.join(dir, 'vercel.json');
  let vercelJson = null;
  const vercelFindings = [];
  if (fs.existsSync(vercelJsonPath)) {
    try {
      vercelJson = JSON.parse(fs.readFileSync(vercelJsonPath, 'utf8'));
      if (Array.isArray(vercelJson.redirects) && vercelJson.redirects.length) {
        vercelFindings.push(`vercel.json defines ${vercelJson.redirects.length} redirect(s) — move them into next.config async redirects() so Next.js standalone serves them.`);
      }
      if (Array.isArray(vercelJson.rewrites) && vercelJson.rewrites.length) {
        vercelFindings.push(`vercel.json defines ${vercelJson.rewrites.length} rewrite(s) — move them into next.config async rewrites().`);
      }
      if (Array.isArray(vercelJson.headers) && vercelJson.headers.length) {
        vercelFindings.push(`vercel.json defines ${vercelJson.headers.length} header rule(s) — move them into next.config async headers().`);
      }
      if (Array.isArray(vercelJson.crons) && vercelJson.crons.length) {
        vercelFindings.push(`vercel.json defines ${vercelJson.crons.length} cron job(s) — schedule via Cloudflare Cron Trigger or external scheduler hitting your secured endpoint.`);
      }
      if (vercelJson.functions && Object.keys(vercelJson.functions).length) {
        vercelFindings.push('vercel.json functions timeout/memory settings are managed by Vigebit Always-On standalone runtime (no 10s serverless timeout).');
      }
    } catch {
      vercelFindings.push('Found vercel.json but could not parse JSON — review manually.');
    }
  }

  // 3. Detect @vercel/* SDK dependencies & pdfkit/@react-pdf/renderer
  const sdkFindings = [];
  for (const item of VERCEL_SDK_GUIDES) {
    if (allDeps[item.pkg]) sdkFindings.push({ pkg: item.pkg, advice: item.advice });
  }
  const hasPdfkit = Boolean(allDeps.pdfkit || allDeps['@react-pdf/renderer'] || fs.existsSync(path.join(dir, 'node_modules', 'pdfkit')));

  // 4. Scan source files for Edge Runtime & VERCEL_URL usage
  const edgeFiles = [];
  const vercelUrlFiles = [];
  const scanRoots = ['src', 'app', 'pages'].map((s) => path.join(dir, s)).filter((p) => fs.existsSync(p));
  const walkSrc = (d, depth) => {
    if (depth > 6) return;
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) walkSrc(full, depth + 1);
        continue;
      }
      if (!/\.(?:[cm]?[jt]sx?)$/.test(ent.name)) continue;
      let content = '';
      try {
        content = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      if (/export\s+const\s+runtime\s*=\s*['"]edge['"]/.test(content)) edgeFiles.push(rel);
      if (/\b(?:NEXT_PUBLIC_)?VERCEL_URL\b/.test(content)) vercelUrlFiles.push(rel);
    }
  };
  for (const sr of scanRoots) walkSrc(sr, 0);

  // 5. Inspect .env files (Zero-Leak: collect key names & in-memory values only for optional --push-env)
  const envFileNames = ['.env', '.env.local', '.env.production', '.env.production.local'];
  const envValues = {};
  const envMeta = new Map();
  const skippedVercelEnv = new Set();
  for (const fname of envFileNames) {
    const parsed = parseSimpleDotEnv(path.join(dir, fname));
    for (const [k, v] of Object.entries(parsed)) {
      if (VERCEL_INTERNAL_ENV_RE.test(k)) {
        skippedVercelEnv.add(k);
        continue;
      }
      envValues[k] = v;
      envMeta.set(k, { key: k, sourceFile: fname, isPublic: /^(NEXT_PUBLIC_|VITE_|PUBLIC_)/i.test(k) });
    }
  }
  const vaultKeys = [...envMeta.values()];
  const usesSupabase = Boolean(allDeps['@supabase/supabase-js'] || vaultKeys.some((v) => /SUPABASE/i.test(v.key)));
  const usesExternalPg = Boolean(envValues.DATABASE_URL || envValues.POSTGRES_PRISMA_URL || envValues.POSTGRES_URL);

  // 6. Apply safe modifications (unless --dry-run)
  const applied = [];
  const warnings = [...vercelFindings];
  if (edgeFiles.length) {
    warnings.push(`Edge Runtime detected in ${edgeFiles.length} file(s) (${edgeFiles.slice(0, 5).join(', ')}) — switch to Node.js runtime if you hit Edge restrictions in standalone mode.`);
  }
  if (vercelUrlFiles.length) {
    warnings.push(`VERCEL_URL referenced in ${vercelUrlFiles.length} file(s) (${vercelUrlFiles.slice(0, 5).join(', ')}) — use process.env.NEXT_PUBLIC_SITE_URL or request Host header on Vigebit.`);
  }

  // 6a. Ensure Next.js output: 'standalone' (with backup) + check pdfkit externalization
  if (det.framework === 'next') {
    if (det.nextOutput !== 'standalone' && det.nextOutput !== 'export') {
      if (dryRun) {
        applied.push(`[dry-run] Would set output: 'standalone' in ${det.nextConfigFile || 'next.config.mjs'}`);
      } else {
        const prevCwd = dir;
        const vgitBackupDir = path.join(prevCwd, '.vgit', 'backup');
        if (!det.nextConfigFile) {
          const cfgName = pkg?.type === 'module' ? 'next.config.js' : 'next.config.mjs';
          const content = `/** Generated by vgit migrate --from vercel */\nconst nextConfig = {\n  output: 'standalone',\n  images: { unoptimized: true },\n};\n\nexport default nextConfig;\n`;
          fs.writeFileSync(path.join(dir, cfgName), content, 'utf8');
          det.nextConfigFile = cfgName;
          det.nextOutput = 'standalone';
          applied.push(`Created ${cfgName} with output: 'standalone'`);
        } else {
          const cfgPath = path.join(dir, det.nextConfigFile);
          const src = fs.readFileSync(cfgPath, 'utf8');
          const patterns = [
            /((?:const|let|var)\s+\w+(?:\s*:\s*[\w.<>]+)?\s*=\s*\{)/,
            /(module\.exports\s*=\s*\{)/,
            /(export\s+default\s*\{)/,
            /(export\s+default\s+\w+\(\s*\{)/,
            /(module\.exports\s*=\s*\w+\(\s*\{)/,
          ];
          const re = patterns.find((p) => p.test(src));
          if (re && !/\boutput\s*:/.test(src)) {
            fs.mkdirSync(vgitBackupDir, { recursive: true });
            fs.writeFileSync(path.join(vgitBackupDir, det.nextConfigFile), src, 'utf8');
            fs.writeFileSync(cfgPath, src.replace(re, `$1\n  output: 'standalone', // added by vgit migrate --from vercel`), 'utf8');
            det.nextOutput = 'standalone';
            applied.push(`Added output: 'standalone' to ${det.nextConfigFile} (backup: .vgit/backup/${det.nextConfigFile})`);
          } else {
            warnings.push(`Could not auto-add output: 'standalone' to ${det.nextConfigFile} — please set output: 'standalone' manually.`);
          }
        }
      }
    }
    if (hasPdfkit && det.nextConfigFile) {
      const cfgTxt = fs.readFileSync(path.join(dir, det.nextConfigFile), 'utf8');
      if (!/serverExternalPackages[\s\S]*pdfkit/.test(cfgTxt)) {
        warnings.push(`Detected pdfkit/@react-pdf/renderer — add serverExternalPackages: ['pdfkit', '@react-pdf/renderer'] to ${det.nextConfigFile} for clean Linux standalone builds.`);
      }
    }
  }

  // 6b. Initialize .vgit/config.json + .vgit/.gitignore
  const vgitDir = path.join(dir, '.vgit');
  const cfgFile = path.join(vgitDir, 'config.json');
  const creds = readGlobalCredentials();
  const ownerHandle = creds?.handle || 'me';
  if (dryRun) {
    applied.push(`[dry-run] Would initialize .vgit/config.json (@${ownerHandle}/${slug})`);
  } else {
    fs.mkdirSync(vgitDir, { recursive: true });
    fs.writeFileSync(path.join(vgitDir, '.gitignore'), '*\n', 'utf8');
    if (!fs.existsSync(cfgFile) || opts.name) {
      const existing = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
      const nextCfg = {
        ...existing,
        ownerHandle: existing.ownerHandle && existing.ownerHandle !== 'me' ? existing.ownerHandle : ownerHandle,
        projectSlug: slug,
        targetDir: existing.targetDir || '.',
        apiUrl: existing.apiUrl || DEFAULT_API,
        migratedFrom: 'vercel',
      };
      fs.writeFileSync(cfgFile, JSON.stringify(nextCfg, null, 2), 'utf8');
      applied.push(`Wrote .vgit/config.json (@${nextCfg.ownerHandle}/${slug})`);
    }
  }

  // 6c. Build Markdown migration report (Zero-Leak: NEVER contains secret values!)
  const reportLines = [
    `# Vigebit Migration Report (from Vercel)`,
    '',
    `- **Project:** \`@${ownerHandle}/${slug}\``,
    `- **Directory:** \`${dir}\``,
    `- **Detected framework:** ${det.frameworkName || det.framework || 'Unknown'}`,
    `- **Vercel files found:** ${[vercelProjectName ? '.vercel/project.json' : null, vercelJson ? 'vercel.json' : null].filter(Boolean).join(', ') || 'none (standard Next.js/web project)'}`,
    `- **Database:** ${usesSupabase ? 'Supabase detected (preserved as-is)' : usesExternalPg ? 'External Postgres URL detected' : 'Vigebit PostgreSQL / VibeDB ready'}`,
    '',
    `## Applied Changes`,
    ...(applied.length ? applied.map((a) => `- ${a}`) : ['- No file edits needed (already Vigebit-ready).']),
    '',
    `## Environment Variables (Zero-Leak — key names only)`,
    `- **Ready for Vigebit Vault (${vaultKeys.length}):** ${vaultKeys.length ? vaultKeys.map((v) => `\`${v.key}\``).join(', ') : 'none found in .env*'}`,
    `- **Skipped Vercel-internal keys (${skippedVercelEnv.size}):** ${skippedVercelEnv.size ? [...skippedVercelEnv].map((k) => `\`${k}\``).join(', ') : 'none'}`,
    '',
  ];
  if (sdkFindings.length) {
    reportLines.push(`## Vercel SDK Packages to Review`);
    for (const s of sdkFindings) reportLines.push(`- \`${s.pkg}\`: ${s.advice}`);
    reportLines.push('');
  }
  if (warnings.length) {
    reportLines.push(`## Action Items & Warnings`);
    for (const w of warnings) reportLines.push(`- ${w}`);
    reportLines.push('');
  }
  reportLines.push(
    `## Next Steps`,
    `1. Sign in (if not already): \`vgit login --web\``,
    ...(vaultKeys.length ? [`2. Push encrypted secrets to Vault: \`vgit env push ${vaultKeys[0].sourceFile}\` (or re-run with \`--push-env\`)`] : []),
    `${vaultKeys.length ? '3' : '2'}. Deploy live (0 server build minutes): \`vgit deploy\``,
    '',
  );
  const reportMd = reportLines.join('\n');
  const reportFile = path.join(vgitDir, 'migration-report.md');
  if (!dryRun) {
    fs.writeFileSync(reportFile, reportMd, 'utf8');
    applied.push('Wrote .vgit/migration-report.md');
  }

  return {
    dir,
    slug,
    ownerHandle,
    framework: det.frameworkName || det.framework || 'unknown',
    dryRun,
    applied,
    warnings,
    sdkFindings,
    edgeFiles,
    vercelUrlFiles,
    vaultKeys,
    skippedVercelEnv: [...skippedVercelEnv],
    envValues,
    reportFile,
    reportMd,
  };
}

async function cmdMigrate(args) {
  let from = '';
  let nameOverride = '';
  let dryRun = false;
  let pushEnv = false;
  let deployNow = false;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--from' && args[i + 1]) from = String(args[++i]).toLowerCase();
    else if (a.startsWith('--from=')) from = a.slice(7).toLowerCase();
    else if ((a === '--name' || a === '-n') && args[i + 1]) nameOverride = String(args[++i]);
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--push-env') pushEnv = true;
    else if (a === '--deploy') deployNow = true;
    else if (!a.startsWith('-')) positional.push(a);
  }

  if (from && from !== 'vercel') {
    abort(L(`⛔ Unsupported migration source "${from}". Currently supported: --from vercel`, `⛔ Chưa hỗ trợ nguồn chuyển đổi "${from}". Hiện hỗ trợ: --from vercel`));
  }

  const targetDir = positional[0] ? path.resolve(CWD, positional[0]) : CWD;
  const res = runVercelMigration(targetDir, { name: nameOverride, dryRun });

  console.log(L(`\n🚀 [vgit migrate --from vercel] ${dryRun ? '(DRY RUN) ' : ''}@${res.ownerHandle}/${res.slug}`, `\n🚀 [vgit migrate --from vercel] ${dryRun ? '(CHẠY THỬ) ' : ''}@${res.ownerHandle}/${res.slug}`));
  console.log(`  • Framework : ${res.framework}`);
  console.log(`  • Directory : ${res.dir}`);
  if (res.applied.length) {
    console.log(L('\nChanges:', '\nThay đổi đã áp dụng:'));
    for (const item of res.applied) console.log(`  ✓ ${item}`);
  }
  console.log(L(`\nSecrets discovered (.env*, values hidden): ${res.vaultKeys.length} ready for Vault, ${res.skippedVercelEnv.length} Vercel-internal skipped.`, `\nBiến môi trường phát hiện (.env*, ẩn giá trị): ${res.vaultKeys.length} sẵn sàng nạp Vault, bỏ qua ${res.skippedVercelEnv.length} biến nội bộ của Vercel.`));
  if (res.sdkFindings.length) {
    console.log(L('\nVercel SDK packages detected:', '\nGói @vercel/* phát hiện:'));
    for (const s of res.sdkFindings) console.log(`  • ${s.pkg}: ${s.advice}`);
  }
  if (res.warnings.length) {
    console.log(L('\nAction items:', '\nMục cần lưu ý:'));
    for (const w of res.warnings) console.log(`  ⚠️  ${w}`);
  }

  if (!dryRun) {
    await writeAiGuide(res.dir).catch(() => null);
  }

  if (pushEnv && !dryRun && res.vaultKeys.length > 0) {
    const creds = readGlobalCredentials();
    if (!creds?.token) {
      console.log(L(`\n⚠️  --push-env skipped: sign in first with \`${VGIT} login --web\`.`, `\n⚠️  Bỏ qua --push-env: hãy đăng nhập trước bằng \`${VGIT} login --web\`.`));
    } else {
      const cfg = JSON.parse(fs.readFileSync(path.join(res.dir, '.vgit', 'config.json'), 'utf8'));
      const owner = appOwner(cfg.ownerHandle, creds);
      const apiUrl = (cfg.apiUrl || DEFAULT_API).replace(/\/$/, '');
      const resp = await apiFetch(`${apiUrl}/api/deployments/env/${encodeURIComponent(owner)}/${encodeURIComponent(cfg.projectSlug)}`, {
        method: 'PUT',
        headers: authHeaders(creds, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ vars: res.envValues }),
      });
      const data = await resp.json().catch(() => ({}));
      explainAuthError(resp, data);
      console.log(L(`\n🔐 [Vault] Pushed ${res.vaultKeys.length} variable(s) encrypted to @${owner}/${cfg.projectSlug}.`, `\n🔐 [Vault] Đã mã hóa & đẩy ${res.vaultKeys.length} biến lên @${owner}/${cfg.projectSlug}.`));
    }
  }

  if (deployNow && !dryRun) {
    console.log(L('\n🚀 [vgit migrate] Deploying to Vigebit…\n', '\n🚀 [vgit migrate] Đang deploy lên Vigebit…\n'));
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, [SELF_PATH, 'deploy', '-m', 'Migrated from Vercel to Vigebit'], { cwd: res.dir, stdio: 'inherit' });
      child.on('exit', (c) => resolve(c ?? 1));
      child.on('error', () => resolve(1));
    });
    if (code !== 0) process.exitCode = code;
    return;
  }

  console.log(L('\nNext steps:', '\nBước tiếp theo:'));
  if (!dryRun) console.log(`  • Full checklist: .vgit/migration-report.md`);
  console.log(`  • ${VGIT} login --web`);
  if (res.vaultKeys.length && !pushEnv) console.log(`  • ${VGIT} env push ${res.vaultKeys[0].sourceFile}`);
  console.log(`  • ${VGIT} deploy\n`);
}

// =============================================================================
// vgit doctor [--fix] [--json] [--strict] [dir]
// Kiểm tra sức khỏe app trước khi `vgit push` / `vgit deploy` và tự vá an toàn (có sao lưu .vgit/backup/):
//   1. next-standalone       : Next.js thiếu `output: 'standalone'` (--fix tự thêm)
//   2. next-pdfkit-fonts     : pdfkit / @react-pdf/renderer thiếu `serverExternalPackages: ['pdfkit']` (--fix tự vá)
//   3. hardcoded-port        : cổng cứng .listen(3000) / `next start -p 3000` không đọc process.env.PORT (--fix tự vá)
//   4. public-secret-leak    : key bí mật lọt vào biến NEXT_PUBLIC_* / VITE_* (Zero-Leak: chỉ báo tên biến)
//   5. env-missing-keys      : biến khai báo trong .env.example nhưng chưa có trong .env* (Zero-Leak)
//   6. gitignore-safety      : .gitignore thiếu .env / .vgit/ / node_modules/ (--fix tự thêm)
//   7. localhost-urls        : gọi cứng http://localhost:... trong mã nguồn
//   8. edge-runtime          : route khai báo `runtime = 'edge'` (Vigebit chạy full Node.js runtime)
//   9. build-size-budget     : kích thước bản build > 80 MB (warn) / > 200 MB (fail) hoặc file public > 25 MB
//  10. sql-safety            : file .sql chứa DROP TABLE / TRUNCATE / DELETE không có WHERE
// =============================================================================

const NEXT_CONFIG_OBJECT_PATTERNS = [
  /((?:const|let|var)\s+\w+(?:\s*:\s*[\w.<>]+)?\s*=\s*\{)/,
  /(module\.exports\s*=\s*\{)/,
  /(export\s+default\s*\{)/,
  /(export\s+default\s+\w+\(\s*\{)/,
  /(module\.exports\s*=\s*\w+\(\s*\{)/,
];

function backupProjectFile(dir, relName, content) {
  const backupPath = path.join(dir, '.vgit', 'backup', relName.replace(/[\\/]+/g, '__'));
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  if (!fs.existsSync(backupPath)) fs.writeFileSync(backupPath, content, 'utf8');
  return path.relative(dir, backupPath).replace(/\\/g, '/');
}

function measureDirSizeExcludingCache(rootDir, maxFiles = 25000) {
  let bytes = 0;
  let files = 0;
  const heavy = [];
  const stack = [rootDir];
  while (stack.length > 0 && files < maxFiles) {
    const cur = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of ents) {
      if (files >= maxFiles) break;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'cache' && path.basename(cur) === '.next') continue;
        if (ent.name === '.git') continue;
        stack.push(full);
      } else if (ent.isFile()) {
        files++;
        try {
          const sz = fs.statSync(full).size;
          bytes += sz;
          if (sz >= 25 * 1024 * 1024) {
            heavy.push({ rel: path.relative(rootDir, full).replace(/\\/g, '/'), mb: Number((sz / 1048576).toFixed(1)) });
          }
        } catch {
          // ignore unreadable file
        }
      }
    }
  }
  heavy.sort((a, b) => b.mb - a.mb);
  return { bytes, files, heavy: heavy.slice(0, 5) };
}

function runDoctor(targetDir, opts = {}) {
  const dir = path.resolve(targetDir || CWD);
  const fix = Boolean(opts.fix);
  const det = detectProject(dir);
  const pkg = det.pkg || {};
  const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const checks = [];
  const fixedItems = [];

  const pushCheck = (c) => checks.push({ fixed: false, fixable: false, hint: '', ...c });

  // 1. Next.js output: 'standalone'
  const isNext = det.framework === 'next';
  if (isNext) {
    if (det.nextOutput === 'standalone' || det.nextOutput === 'export') {
      pushCheck({
        id: 'next-standalone',
        status: 'pass',
        title: L("Next.js output mode", "Cấu hình output Next.js"),
        detail: `${det.nextConfigFile || 'next.config'} -> output: '${det.nextOutput}'`,
      });
    } else if (fix) {
      let ok = false;
      let fixNote = '';
      if (!det.nextConfigFile) {
        const cfgFile = pkg.type === 'module' ? 'next.config.js' : 'next.config.mjs';
        fs.writeFileSync(
          path.join(dir, cfgFile),
          `/** Added by vgit doctor: standalone build for Vigebit */\nconst nextConfig = {\n  output: 'standalone',\n};\n\nexport default nextConfig;\n`,
          'utf8',
        );
        det.nextConfigFile = cfgFile;
        det.nextOutput = 'standalone';
        ok = true;
        fixNote = `Created ${cfgFile} with output: 'standalone'`;
      } else {
        const cfgPath = path.join(dir, det.nextConfigFile);
        const src = fs.readFileSync(cfgPath, 'utf8');
        if (!/\boutput\s*:/.test(src)) {
          const re = NEXT_CONFIG_OBJECT_PATTERNS.find((p) => p.test(src));
          if (re) {
            backupProjectFile(dir, det.nextConfigFile, src);
            fs.writeFileSync(cfgPath, src.replace(re, `$1\n  output: 'standalone', // added by vgit doctor`), 'utf8');
            det.nextOutput = 'standalone';
            ok = true;
            fixNote = `Added output: 'standalone' to ${det.nextConfigFile}`;
          }
        }
      }
      if (ok) {
        fixedItems.push(fixNote);
        pushCheck({
          id: 'next-standalone',
          status: 'pass',
          fixed: true,
          fixable: true,
          title: L("Next.js output: 'standalone'", "Next.js output: 'standalone'"),
          detail: fixNote,
        });
      } else {
        pushCheck({
          id: 'next-standalone',
          status: 'fail',
          fixable: false,
          title: L("Next.js output: 'standalone' missing", "Thiếu output: 'standalone' trong Next.js"),
          detail: L(`${det.nextConfigFile || 'next.config'} could not be auto-patched.`, `Không thể tự vá ${det.nextConfigFile || 'next.config'}.`),
          hint: L(`Set output: 'standalone' inside ${det.nextConfigFile || 'next.config.mjs'}.`, `Thêm output: 'standalone' vào ${det.nextConfigFile || 'next.config.mjs'}.`),
        });
      }
    } else {
      pushCheck({
        id: 'next-standalone',
        status: 'fail',
        fixable: true,
        title: L("Next.js missing output: 'standalone'", "Next.js thiếu output: 'standalone'"),
        detail: L("VPS standalone runtime requires output: 'standalone' (or 'export' for static sites).", "Runtime trên VPS cần output: 'standalone' (hoặc 'export' nếu xuất tĩnh)."),
        hint: L(`Run \`${VGIT} doctor --fix\` to add it automatically (with backup).`, `Chạy \`${VGIT} doctor --fix\` để tự thêm an toàn (có sao lưu).`),
      });
    }
  }

  // 2. pdfkit / @react-pdf/renderer font tracing on Next.js standalone
  const hasPdfkit = Boolean(allDeps.pdfkit || allDeps['@react-pdf/renderer'] || fs.existsSync(path.join(dir, 'node_modules', 'pdfkit')));
  if (isNext && hasPdfkit) {
    const cfgFile = det.nextConfigFile;
    const cfgPath = cfgFile ? path.join(dir, cfgFile) : '';
    const cfgSrc = cfgPath && fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
    const hasExternalPdfkit =
      /server(?:Components)?ExternalPackages\s*:\s*\[[^\]]*['"`]pdfkit['"`]/s.test(cfgSrc) ||
      /outputFileTracingIncludes\s*:\s*\{[^}]*pdfkit/s.test(cfgSrc);

    if (hasExternalPdfkit) {
      pushCheck({
        id: 'next-pdfkit-fonts',
        status: 'pass',
        title: L('pdfkit font bundling (Next.js standalone)', 'Cấu hình font pdfkit (Next.js standalone)'),
        detail: `${cfgFile} externalizes/traces pdfkit`,
      });
    } else if (fix && cfgPath && cfgSrc) {
      let patched = '';
      if (/serverExternalPackages\s*:\s*\[/.test(cfgSrc)) {
        patched = cfgSrc.replace(/(serverExternalPackages\s*:\s*\[)/, `$1'pdfkit', `);
      } else {
        const re = NEXT_CONFIG_OBJECT_PATTERNS.find((p) => p.test(cfgSrc));
        if (re) {
          patched = cfgSrc.replace(re, `$1\n  serverExternalPackages: ['pdfkit'], // added by vgit doctor: prevents #standard-fonts/Helvetica crash`);
        }
      }
      if (patched) {
        backupProjectFile(dir, cfgFile, cfgSrc);
        fs.writeFileSync(cfgPath, patched, 'utf8');
        const note = `Added serverExternalPackages: ['pdfkit'] to ${cfgFile}`;
        fixedItems.push(note);
        pushCheck({
          id: 'next-pdfkit-fonts',
          status: 'pass',
          fixed: true,
          fixable: true,
          title: L('pdfkit font bundling (Next.js standalone)', 'Cấu hình font pdfkit (Next.js standalone)'),
          detail: note,
        });
      } else {
        pushCheck({
          id: 'next-pdfkit-fonts',
          status: 'fail',
          fixable: false,
          title: L('pdfkit needs serverExternalPackages in next.config', 'pdfkit cần khai báo serverExternalPackages trong next.config'),
          detail: L("Without it, VPS crashes with: Cannot find module '#standard-fonts/Helvetica'.", "Thiếu cấu hình này app trên VPS sẽ lỗi: Cannot find module '#standard-fonts/Helvetica'."),
          hint: L(`Add serverExternalPackages: ['pdfkit'] to ${cfgFile}.`, `Thêm serverExternalPackages: ['pdfkit'] vào ${cfgFile}.`),
        });
      }
    } else {
      pushCheck({
        id: 'next-pdfkit-fonts',
        status: 'fail',
        fixable: Boolean(cfgFile),
        title: L('pdfkit missing serverExternalPackages (will crash on VPS)', 'pdfkit thiếu serverExternalPackages (sẽ crash trên VPS)'),
        detail: L("Detected pdfkit/@react-pdf/renderer without serverExternalPackages: ['pdfkit'] -> '#standard-fonts/Helvetica' crash.", "Phát hiện pdfkit/@react-pdf/renderer nhưng chưa đặt serverExternalPackages: ['pdfkit'] -> lỗi '#standard-fonts/Helvetica'."),
        hint: L(`Run \`${VGIT} doctor --fix\` to patch ${cfgFile || 'next.config'} automatically.`, `Chạy \`${VGIT} doctor --fix\` để tự vá ${cfgFile || 'next.config'}.`),
      });
    }
  }

  // 3. Hardcoded ports in package.json start script or custom server entry files
  const portHits = [];
  const startScript = String(pkg.scripts?.start ?? '');
  const hasHardcodedNextStartPort = /\bnext\s+start\b[^\n]*?(?:-p|--port)[=\s]+(\d{2,5})\b/.test(startScript) && !/PORT/.test(startScript);
  if (hasHardcodedNextStartPort) portHits.push({ file: 'package.json', kind: 'next-start' });

  const serverCandidates = ['server.js', 'server.mjs', 'server.cjs', 'index.js', 'app.js', 'src/server.ts', 'src/server.js'];
  for (const rel of serverCandidates) {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full)) continue;
    let src = '';
    try {
      src = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (/\.listen\(\s*(?:3000|3001|4000|5000|8000|8080)\b/.test(src) && !/process\.env\.PORT/.test(src)) {
      portHits.push({ file: rel, kind: 'listen' });
    }
  }

  if (portHits.length === 0) {
    pushCheck({
      id: 'hardcoded-port',
      status: 'pass',
      title: L('Dynamic PORT handling', 'Cổng chạy động (process.env.PORT)'),
      detail: L('No hardcoded server port detected.', 'Không phát hiện cổng server viết cứng.'),
    });
  } else if (fix) {
    const fixedFiles = [];
    for (const hit of portHits) {
      const full = path.join(dir, hit.file);
      const src = fs.readFileSync(full, 'utf8');
      backupProjectFile(dir, hit.file, src);
      if (hit.kind === 'next-start') {
        const parsedPkg = JSON.parse(src);
        parsedPkg.scripts.start = parsedPkg.scripts.start.replace(/\s+(?:-p|--port)[=\s]+\d{2,5}\b/g, '').trim();
        fs.writeFileSync(full, `${JSON.stringify(parsedPkg, null, 2)}\n`, 'utf8');
        fixedFiles.push('package.json (removed hardcoded -p port from scripts.start)');
      } else {
        const patched = src.replace(/\.listen\(\s*(3000|3001|4000|5000|8000|8080)\b/g, '.listen(Number(process.env.PORT) || $1');
        fs.writeFileSync(full, patched, 'utf8');
        fixedFiles.push(`${hit.file} (.listen -> Number(process.env.PORT) || ...)`);
      }
    }
    for (const f of fixedFiles) fixedItems.push(f);
    pushCheck({
      id: 'hardcoded-port',
      status: 'pass',
      fixed: true,
      fixable: true,
      title: L('Dynamic PORT handling', 'Cổng chạy động (process.env.PORT)'),
      detail: fixedFiles.join('; '),
    });
  } else {
    pushCheck({
      id: 'hardcoded-port',
      status: 'fail',
      fixable: true,
      title: L('Hardcoded server port detected', 'Phát hiện cổng server viết cứng'),
      detail: `${portHits.map((h) => h.file).join(', ')} — ${L('Vigebit assigns a dynamic PORT (4601+) on VPS.', 'Vigebit cấp cổng động (4601+) trên VPS.')}`,
      hint: L(`Run \`${VGIT} doctor --fix\` or read process.env.PORT.`, `Chạy \`${VGIT} doctor --fix\` hoặc đọc process.env.PORT.`),
    });
  }

  // 4. Env inspection (Zero-Leak: key names only, NEVER print values!)
  const envFileNames = ['.env', '.env.local', '.env.production', '.env.production.local'];
  const localEnvMap = {};
  for (const fname of envFileNames) {
    Object.assign(localEnvMap, parseSimpleDotEnv(path.join(dir, fname)));
  }
  const exampleEnvKeys = new Set([
    ...Object.keys(parseSimpleDotEnv(path.join(dir, '.env.example'))),
    ...Object.keys(parseSimpleDotEnv(path.join(dir, '.env.sample'))),
  ]);
  const missingExampleKeys = [...exampleEnvKeys].filter((k) => !Object.hasOwn(localEnvMap, k) && !VERCEL_INTERNAL_ENV_RE.test(k));

  if (exampleEnvKeys.size === 0 || missingExampleKeys.length === 0) {
    pushCheck({
      id: 'env-missing-keys',
      status: 'pass',
      title: L('.env completeness', 'Đủ biến môi trường (.env)'),
      detail:
        exampleEnvKeys.size > 0
          ? L(`All ${exampleEnvKeys.size} keys from .env.example are present.`, `Đủ cả ${exampleEnvKeys.size} biến khai báo trong .env.example.`)
          : L(`${Object.keys(localEnvMap).length} local .env key(s) detected.`, `Phát hiện ${Object.keys(localEnvMap).length} biến .env cục bộ.`),
    });
  } else {
    pushCheck({
      id: 'env-missing-keys',
      status: 'warn',
      title: L(`${missingExampleKeys.length} key(s) from .env.example missing locally`, `Thiếu ${missingExampleKeys.length} biến từ .env.example`),
      detail: missingExampleKeys.slice(0, 12).join(', ') + (missingExampleKeys.length > 12 ? ` (+${missingExampleKeys.length - 12})` : ''),
      hint: L(`Set them in .env.local or push to Vigebit .env Vault (\`${VGIT} env push .env.local\`).`, `Thêm vào .env.local hoặc đẩy lên .env Vault (\`${VGIT} env push .env.local\`).`),
    });
  }

  // 5. Public secret leak check (Zero-Leak: never output values)
  const leakedPublicKeys = [];
  for (const [k, v] of Object.entries(localEnvMap)) {
    if (!/^(NEXT_PUBLIC_|VITE_|PUBLIC_)/i.test(k)) continue;
    const suspiciousName = /(SECRET|PRIVATE_KEY|SERVICE_ROLE|DATABASE_URL|ADMIN_KEY|PASSWORD)/i.test(k);
    const suspiciousValue = /^(?:sk-|sk_live_|ghp_|github_pat_|AIza[0-9A-Za-z_-]{20,}|postgres(?:ql)?:\/\/)/i.test(String(v).trim());
    if (suspiciousName || suspiciousValue) leakedPublicKeys.push(k);
  }
  if (leakedPublicKeys.length === 0) {
    pushCheck({
      id: 'public-secret-leak',
      status: 'pass',
      title: L('Client env secret hygiene (NEXT_PUBLIC_ / VITE_)', 'An toàn khóa bí mật phía client (NEXT_PUBLIC_ / VITE_)'),
      detail: L('No secret keys exposed in NEXT_PUBLIC_* or VITE_* variables.', 'Không phát hiện khóa bí mật lọt vào biến NEXT_PUBLIC_* hay VITE_*.'),
    });
  } else {
    pushCheck({
      id: 'public-secret-leak',
      status: 'fail',
      title: L(`Secret key exposed in client variable(s): ${leakedPublicKeys.join(', ')}`, `Khóa bí mật bị lộ trong biến client: ${leakedPublicKeys.join(', ')}`),
      detail: L('NEXT_PUBLIC_* / VITE_* values are bundled into browser JavaScript.', 'Biến NEXT_PUBLIC_* / VITE_* bị đóng gói thẳng vào JS trình duyệt.'),
      hint: L('Remove the NEXT_PUBLIC_/VITE_ prefix and call via server API route or window.VibeDB.proxy.', 'Bỏ tiền tố NEXT_PUBLIC_/VITE_ và gọi qua API route phía server hoặc window.VibeDB.proxy.'),
    });
  }

  // 6. .gitignore safety (.env, .env.local, .vgit/, node_modules/)
  const gitignorePath = path.join(dir, '.gitignore');
  const existingGi = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const giLines = new Set(existingGi.split(/\r?\n/).map((l) => l.trim()));
  const requiredIgnores = ['.env', '.env.local', '.vgit/', 'node_modules/'];
  const missingIgnores = requiredIgnores.filter((item) => {
    const bare = item.replace(/\/$/, '');
    return !giLines.has(item) && !giLines.has(bare) && !(item === '.env.local' && giLines.has('.env*.local'));
  });
  if (missingIgnores.length === 0) {
    pushCheck({
      id: 'gitignore-safety',
      status: 'pass',
      title: L('.gitignore secret & artifact protection', 'Bảo vệ .env và .vgit trong .gitignore'),
      detail: L('.env, .vgit/, and node_modules/ are ignored.', 'Đã chặn .env, .vgit/ và node_modules/.'),
    });
  } else if (fix) {
    const appendBlock = `${existingGi && !existingGi.endsWith('\n') ? '\n' : ''}${existingGi ? '\n' : ''}# Added by vgit doctor\n${missingIgnores.join('\n')}\n`;
    fs.writeFileSync(gitignorePath, existingGi + appendBlock, 'utf8');
    const note = `Added ${missingIgnores.join(', ')} to .gitignore`;
    fixedItems.push(note);
    pushCheck({
      id: 'gitignore-safety',
      status: 'pass',
      fixed: true,
      fixable: true,
      title: L('.gitignore secret & artifact protection', 'Bảo vệ .env và .vgit trong .gitignore'),
      detail: note,
    });
  } else {
    pushCheck({
      id: 'gitignore-safety',
      status: 'warn',
      fixable: true,
      title: L(`.gitignore missing: ${missingIgnores.join(', ')}`, `.gitignore còn thiếu: ${missingIgnores.join(', ')}`),
      detail: L('Prevents accidentally committing secrets or local build metadata.', 'Tránh lỡ tay commit file .env hoặc thư mục .vgit lên Git.'),
      hint: L(`Run \`${VGIT} doctor --fix\` to add them automatically.`, `Chạy \`${VGIT} doctor --fix\` để tự bổ sung.`),
    });
  }

  // 7 & 8. Source scan: hardcoded localhost URLs & Edge Runtime
  const localhostFiles = [];
  const edgeFiles = [];
  const scanRoots = ['src', 'app', 'pages', 'components', 'lib'].map((s) => path.join(dir, s)).filter((p) => fs.existsSync(p));
  const walkSrc = (d, depth) => {
    if (depth > 6) return;
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) walkSrc(full, depth + 1);
        continue;
      }
      if (!/\.(?:[cm]?[jt]sx?)$/.test(ent.name) || /\.(?:test|spec)\./.test(ent.name)) continue;
      let content = '';
      try {
        content = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      if (/export\s+const\s+runtime\s*=\s*['"]edge['"]/.test(content)) edgeFiles.push(rel);
      const lines = content.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
        if (
          /['"`]https?:\/\/(?:localhost|127\.0\.0\.1):\d+/i.test(line) &&
          !/(?:\|\||\?\?|process\.env|import\.meta\.env|NODE_ENV|fallback|default)/i.test(line)
        ) {
          localhostFiles.push(rel);
          break;
        }
      }
    }
  };
  for (const sr of scanRoots) walkSrc(sr, 0);

  if (localhostFiles.length === 0) {
    pushCheck({
      id: 'localhost-urls',
      status: 'pass',
      title: L('Production URL portability', 'Không viết cứng URL localhost'),
      detail: L('No hardcoded http://localhost:<port> endpoints found.', 'Không thấy đường dẫn http://localhost:<port> viết cứng.'),
    });
  } else {
    pushCheck({
      id: 'localhost-urls',
      status: 'warn',
      title: L(`Hardcoded localhost URL in ${localhostFiles.length} file(s)`, `Viết cứng URL localhost trong ${localhostFiles.length} file`),
      detail: localhostFiles.slice(0, 6).join(', ') + (localhostFiles.length > 6 ? ` (+${localhostFiles.length - 6})` : ''),
      hint: L('Use relative paths (/api/...) or process.env.NEXT_PUBLIC_API_URL so requests work on *.vigebit.app.', 'Dùng đường dẫn tương đối (/api/...) hoặc biến môi trường để app chạy đúng trên *.vigebit.app.'),
    });
  }

  if (isNext) {
    if (edgeFiles.length === 0) {
      pushCheck({
        id: 'edge-runtime',
        status: 'pass',
        title: L('Next.js Node runtime compatibility', 'Tương thích Node runtime của Next.js'),
        detail: L("No Edge-only runtime exports found.", "Không có route khóa cứng runtime = 'edge'."),
      });
    } else {
      pushCheck({
        id: 'edge-runtime',
        status: 'warn',
        title: L(`Edge runtime found in ${edgeFiles.length} file(s)`, `Phát hiện runtime = 'edge' trong ${edgeFiles.length} file`),
        detail: edgeFiles.slice(0, 6).join(', '),
        hint: L("Vigebit runs full Node.js standalone — consider switching to runtime = 'nodejs' or removing the export.", "Vigebit chạy full Node.js standalone — nên đổi sang runtime = 'nodejs' hoặc bỏ dòng export."),
      });
    }
  }

  // 9. Build artifact size & huge public files
  const buildDirCandidates = isNext ? ['.next/standalone', 'out'] : ['dist', 'build', 'out'];
  const existingBuild = buildDirCandidates.map((r) => ({ rel: r, full: path.join(dir, r) })).find((c) => fs.existsSync(c.full));
  const publicDir = path.join(dir, 'public');
  const publicHeavy = fs.existsSync(publicDir) ? measureDirSizeExcludingCache(publicDir, 5000).heavy : [];
  const buildStats = existingBuild ? measureDirSizeExcludingCache(existingBuild.full) : null;
  const buildMb = buildStats ? Number((buildStats.bytes / 1048576).toFixed(1)) : 0;

  if (buildMb > 200) {
    pushCheck({
      id: 'build-size-budget',
      status: 'fail',
      title: L(`Build output ${existingBuild.rel} is very large (${buildMb} MB)`, `Thư mục build ${existingBuild.rel} quá lớn (${buildMb} MB)`),
      detail: L('Exceeds typical VPS upload/storage budget (>200 MB).', 'Vượt ngưỡng gói upload/lưu trữ khuyến nghị (>200 MB).'),
      hint: L('Move large media/videos to VibeFiles or Cloudflare R2 and exclude unused assets.', 'Chuyển video/ảnh dung lượng lớn sang VibeFiles hoặc Cloudflare R2.'),
    });
  } else if (buildMb > 80 || publicHeavy.length > 0) {
    const detailParts = [];
    if (buildMb > 80) detailParts.push(`${existingBuild.rel}: ${buildMb} MB`);
    if (publicHeavy.length > 0) detailParts.push(`public/: ${publicHeavy.map((h) => `${h.rel} (${h.mb} MB)`).join(', ')}`);
    pushCheck({
      id: 'build-size-budget',
      status: 'warn',
      title: L('Large build or static asset detected', 'Phát hiện bản build hoặc file tĩnh lớn'),
      detail: detailParts.join(' · '),
      hint: L('Consider compressing media or hosting >25 MB files on VibeFiles/R2 for faster deploys.', 'Nên nén ảnh/video hoặc đặt file >25 MB trên VibeFiles/R2 để push nhanh hơn.'),
    });
  } else {
    pushCheck({
      id: 'build-size-budget',
      status: 'pass',
      title: L('Build & asset size budget', 'Kích thước bản build & tài nguyên'),
      detail: existingBuild ? `${existingBuild.rel}: ${buildMb} MB` : L('No oversized files (>25 MB) found in public/.', 'Không có file quá lớn (>25 MB) trong public/.'),
    });
  }

  // 10. SQL Safety Guard preview
  const dangerousSql = [];
  const scanSql = (d, depth) => {
    if (depth > 3) return;
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) scanSql(full, depth + 1);
        continue;
      }
      if (!ent.name.toLowerCase().endsWith('.sql')) continue;
      let sql = '';
      try {
        sql = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      const stripped = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
      if (/\b(?:DROP\s+TABLE|TRUNCATE\s+TABLE|TRUNCATE\s+\w+)\b/i.test(stripped) || /\bDELETE\s+FROM\s+[\w."]+\s*;/i.test(stripped)) {
        dangerousSql.push(path.relative(dir, full).replace(/\\/g, '/'));
      }
    }
  };
  scanSql(dir, 0);

  if (dangerousSql.length === 0) {
    pushCheck({
      id: 'sql-safety',
      status: 'pass',
      title: L('SQL Safety Guard check', 'Kiểm tra an toàn file SQL'),
      detail: L('No destructive DROP/TRUNCATE statements found in *.sql files.', 'Không có lệnh DROP/TRUNCATE nguy hiểm trong các file *.sql.'),
    });
  } else {
    pushCheck({
      id: 'sql-safety',
      status: 'warn',
      title: L(`Destructive SQL detected in ${dangerousSql.length} file(s)`, `Phát hiện lệnh SQL phá hủy trong ${dangerousSql.length} file`),
      detail: dangerousSql.slice(0, 6).join(', '),
      hint: L('Use idempotent migrations (CREATE TABLE IF NOT EXISTS) or pass --force-sql only if intentional.', 'Dùng migration an toàn (CREATE TABLE IF NOT EXISTS) hoặc chỉ dùng --force-sql khi thật sự có chủ đích.'),
    });
  }

  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  const passed = checks.filter((c) => c.status === 'pass').length;
  const score = Math.max(0, Math.min(100, 100 - fails * 20 - warns * 5));

  return {
    dir,
    framework: det.label,
    kind: det.framework,
    score,
    summary: { passed, warns, fails, fixed: fixedItems.length },
    fixedItems,
    checks,
    det,
  };
}

function formatDoctorMarkdown(report) {
  const lines = [
    `# Vigebit Doctor Report — ${report.framework} (Readiness Score: ${report.score}/100)`,
    `- Directory: \`${report.dir}\``,
    `- Summary: ${report.summary.passed} passed · ${report.summary.warns} warnings · ${report.summary.fails} failed${report.summary.fixed ? ` · ${report.summary.fixed} auto-fixed` : ''}`,
    '',
  ];
  for (const c of report.checks) {
    const icon = c.status === 'pass' ? (c.fixed ? '🛠️ FIXED' : '✅ PASS') : c.status === 'warn' ? '⚠️ WARN' : '❌ FAIL';
    lines.push(`- **${icon}** [${c.id}] ${c.title}${c.detail ? ` — ${c.detail}` : ''}`);
    if (c.hint && c.status !== 'pass') lines.push(`  - Fix: ${c.hint}`);
  }
  return lines.join('\n');
}

function cmdDoctor(args) {
  let fix = false;
  let asJson = false;
  let strict = false;
  const positional = [];
  for (const a of args) {
    if (a === '--fix') fix = true;
    else if (a === '--json') asJson = true;
    else if (a === '--strict') strict = true;
    else if (!a.startsWith('-')) positional.push(a);
  }
  const targetDir = positional[0]
    ? path.resolve(CWD, positional[0])
    : path.resolve(CWD, fs.existsSync(CONFIG_FILE) ? readConfig().targetDir || '.' : '.');
  const report = runDoctor(targetDir, { fix });

  if (asJson) {
    const { det: _det, ...jsonOut } = report;
    console.log(JSON.stringify(jsonOut, null, 2));
    if (strict && report.summary.fails > 0) process.exitCode = 1;
    return;
  }

  printDetection(report.det);
  console.log('');
  console.log(L(`🩺 [vgit doctor] Pre-deploy health check — Score: ${report.score}/100`, `🩺 [vgit doctor] Kiểm tra sức khỏe trước khi deploy — Điểm: ${report.score}/100`));
  for (const c of report.checks) {
    const icon = c.status === 'pass' ? (c.fixed ? '🛠️ ' : '✅') : c.status === 'warn' ? '⚠️ ' : '❌';
    console.log(`  ${icon} [${c.id}] ${c.title}`);
    if (c.detail) console.log(`      ${c.detail}`);
    if (c.hint && c.status !== 'pass') console.log(`      ↳ ${c.hint}`);
  }
  if (report.fixedItems.length > 0) {
    console.log(L(`\n✨ Auto-fixed ${report.fixedItems.length} issue(s) (originals backed up in .vgit/backup/).`, `\n✨ Đã tự sửa ${report.fixedItems.length} lỗi (bản gốc sao lưu tại .vgit/backup/).`));
  }
  const fixableLeft = report.checks.filter((c) => c.status !== 'pass' && c.fixable).length;
  if (!fix && fixableLeft > 0) {
    console.log(L(`\n💡 Tip: ${fixableLeft} issue(s) can be fixed automatically with \`${VGIT} doctor --fix\`.`, `\n💡 Mẹo: có ${fixableLeft} lỗi tự sửa được bằng lệnh \`${VGIT} doctor --fix\`.`));
  }
  console.log(
    L(
      `\nSummary: ${report.summary.passed} passed, ${report.summary.warns} warning(s), ${report.summary.fails} failed.\n`,
      `\nTổng kết: ${report.summary.passed} đạt, ${report.summary.warns} cảnh báo, ${report.summary.fails} lỗi.\n`,
    ),
  );
  if (strict && report.summary.fails > 0) process.exitCode = 1;
}

// =============================================================================
// vgit mcp — MCP server (stdio, JSON-RPC 2.0) cho AI agent: Claude Code, Codex, Cursor, Antigravity…
// Agent gọi tool thay vì đọc output terminal: deploy, xem lỗi, log, tài nguyên, rollback, .env, SQL.
// Đăng nhập dùng chung ~/.vibegit/credentials.json (vgit login --web) hoặc VIBEGIT_TOKEN.
// stdout chỉ chở JSON-RPC; mọi chữ khác đi stderr.
// =============================================================================

const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MCP_SERVER_VERSION = '1.0.0';
const MCP_DEPLOY_TIMEOUT_MS = 20 * 60_000;

class McpToolError extends Error {}

const MCP_APP_PROPS = {
  app: { type: 'string', description: L('App name (projectSlug). Empty = the app linked to folder dir (.vgit/config.json).', 'Tên app (projectSlug). Bỏ trống = app gắn với thư mục dir (.vgit/config.json).') },
  dir: { type: 'string', description: L("Project folder (absolute path). Empty = the agent's working folder.", 'Thư mục dự án (đường dẫn tuyệt đối). Bỏ trống = thư mục làm việc của agent.') },
};

const MCP_TOOLS = [
  {
    name: 'vibegit_whoami',
    title: L('VibeGit account', 'Tài khoản VibeGit'),
    description: L('Check whether this machine is signed in to VibeGit, with which account and which API. Call this first; if not signed in, ask the user to run `vgit login --web`.', 'Kiểm tra máy này đã đăng nhập VibeGit chưa, tài khoản nào, API nào. Gọi đầu tiên; nếu chưa đăng nhập, nhờ người dùng chạy `vgit login --web`.'),
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_detect',
    title: L('Detect project', 'Nhận diện dự án'),
    description: L('Detect the project in a folder (framework, package manager, build folder, .env files, Supabase/Vercel, deployable subfolders). Does not build or upload.', 'Nhận diện dự án trong thư mục (framework, trình quản lý gói, thư mục build, file .env, Supabase/Vercel, thư mục con deploy được). Không build, không tải lên.'),
    inputSchema: { type: 'object', properties: { dir: MCP_APP_PROPS.dir } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_create',
    title: L('Create a new app from a template', 'Tạo app mới từ mẫu'),
    description: L(
      'Create a new app folder from a VibeGit template (deployable right away). Library of 10 complete, professional web templates (company, architecture, shop, cosmetics, blog, portfolio, spa, dental…) — call vibegit_templates to see the keys. 5 basic templates: landing (intro page + email signup form), blog (posts + comments), crud (data management with VibeDB), form (form + VibeFiles upload), nextjs (Next.js App Router standalone). Also writes VIBEGIT.md/AGENTS.md/CLAUDE.md. Use when the user wants a new app from scratch; then edit the content as requested and call vibegit_deploy with the returned dir (or set deploy=true).',
      'Tạo thư mục app mới từ mẫu VibeGit (deploy được ngay). Thư viện 10 mẫu web hoàn chỉnh, giao diện chuyên nghiệp (công ty, kiến trúc, cửa hàng, mỹ phẩm, blog, portfolio, spa, nha khoa…) — gọi vibegit_templates để xem key. 5 mẫu cơ bản: landing (trang giới thiệu + form nhận email), blog (bài viết + bình luận), crud (quản lý dữ liệu bằng VibeDB), form (form + tải file VibeFiles), nextjs (Next.js App Router standalone). Ghi kèm VIBEGIT.md/AGENTS.md/CLAUDE.md. Dùng khi người dùng muốn làm app mới từ đầu; sau đó sửa nội dung theo yêu cầu rồi gọi vibegit_deploy với dir trả về (hoặc đặt deploy=true).',
    ),
    inputSchema: {
      type: 'object',
      properties: {
        template: { type: 'string', description: L(`Template key: ${Object.keys(CREATE_TEMPLATES).join(', ')} or a key from vibegit_templates (e.g. "spa-salon").`, `Key của mẫu: ${Object.keys(CREATE_TEMPLATES).join(', ')} hoặc key từ vibegit_templates (vd "spa-salon").`) },
        name: { type: 'string', description: L('App name = folder name + domain (lowercase ASCII letters, digits, -). Accented letters are converted to plain ones.', 'Tên app = tên thư mục + tên miền (chữ thường không dấu, số, dấu -). Có dấu sẽ được chuyển sang không dấu.') },
        dir: { type: 'string', description: L('Parent folder (absolute path) to create the app folder in. Empty = the agent working directory.', 'Thư mục cha (đường dẫn tuyệt đối) để tạo thư mục app trong đó. Bỏ trống = thư mục làm việc của agent.') },
        title: { type: 'string', description: L('Display title of the app (accents allowed). Empty = derived from name.', 'Tiêu đề hiển thị của app (có dấu được). Bỏ trống = suy ra từ name.') },
        deploy: { type: 'boolean', description: L('true = deploy right after creating (must be signed in).', 'true = tạo xong deploy luôn (cần đã đăng nhập).') },
        lang: { type: 'string', enum: ['en', 'vi'], description: L("Content language of library templates: en (default) or vi. Pick the language of the user / the app's visitors.", 'Ngôn ngữ nội dung của mẫu thư viện: en (mặc định) hoặc vi. Chọn theo ngôn ngữ người dùng / khách của app.') },
      },
      required: ['template', 'name'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'vibegit_templates',
    title: L('Web template list', 'Danh sách mẫu web'),
    description: L('List templates usable with vibegit_create: 5 basic templates + the library of complete web templates by group (Business, Sales, Personal, Services), with descriptions, VibeDB tables and preview links. Call before picking a template for the user.', 'Liệt kê mẫu dùng được với vibegit_create: 5 mẫu cơ bản + thư viện mẫu web hoàn chỉnh theo nhóm (Doanh nghiệp, Bán hàng, Cá nhân, Dịch vụ), kèm mô tả, bảng dữ liệu VibeDB và link xem thử. Gọi trước khi chọn mẫu cho người dùng.'),
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: L('Filter by group: doanh-nghiep (business) | ban-hang (sales) | ca-nhan (personal) | dich-vu (services).', 'Lọc theo nhóm: doanh-nghiep | ban-hang | ca-nhan | dich-vu.') },
        lang: { type: 'string', enum: ['en', 'vi'], description: L('Language of names/descriptions + previews: en (default) or vi. Pick the language the user is speaking.', 'Ngôn ngữ tên/mô tả + bản xem thử: en (mặc định) hoặc vi. Chọn theo ngôn ngữ người dùng đang nói.') },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_doctor',
    title: L('Pre-deploy health check & auto-fix', 'Kiểm tra sức khỏe & tự sửa lỗi trước khi deploy'),
    description: L(
      'Run 10 pre-deploy health checks on a project folder before deploying to Vigebit: Next.js output: "standalone", pdfkit font bundling, hardcoded server ports, NEXT_PUBLIC_/VITE_ secret leaks (Zero-Leak), missing .env.example keys, .gitignore safety, hardcoded localhost URLs, Edge runtime, build size budget, and SQL safety. Set fix=true to auto-patch fixable issues safely with .vgit/backup/ backups.',
      'Chạy 10 kiểm tra sức khỏe trước khi deploy lên Vigebit: Next.js output: "standalone", lỗi font pdfkit, cổng server viết cứng, rò rỉ khóa bí mật NEXT_PUBLIC_/VITE_ (không lộ giá trị), biến thiếu từ .env.example, .gitignore, URL localhost viết cứng, Edge runtime, kích thước bản build và an toàn SQL. Đặt fix=true để tự vá các lỗi sửa được (có sao lưu tại .vgit/backup/).',
    ),
    inputSchema: {
      type: 'object',
      properties: {
        dir: MCP_APP_PROPS.dir,
        fix: { type: 'boolean', description: L('true = auto-fix safe issues (standalone, pdfkit, hardcoded port, .gitignore) with backups.', 'true = tự động sửa các lỗi an toàn (standalone, pdfkit, cổng cứng, .gitignore) có sao lưu.') },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'vibegit_news_list',
    title: L('List Vigebit News articles', 'Danh sách bài viết News trên Vigebit'),
    description: L(
      'List existing News articles on Vigebit (including drafts when signed in as ADMIN). Call before publishing a new article to avoid duplicate slugs and cross-link existing posts.',
      'Liệt kê các bài viết News hiện có trên Vigebit (gồm cả bản nháp khi đăng nhập ADMIN). Gọi trước khi đăng bài mới để tránh trùng slug và chèn link liên kết nội bộ.',
    ),
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: L('Optional search keyword.', 'Từ khóa tìm kiếm tùy chọn.') },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_news_publish',
    title: L('Publish or update a Vigebit News article', 'Đăng hoặc cập nhật bài viết News trên Vigebit'),
    description: L(
      'Create or update an SEO + AI-SEO News article on vigebit.com/news/<slug> (requires ADMIN session). Supports bilingual EN/VI title, summary, Markdown body, and structured FAQs (rendered as NewsArticle + FAQPage JSON-LD, RSS feed, /llms.txt, and sitemap.xml immediately).',
      'Tạo mới hoặc cập nhật bài viết News chuẩn Google SEO + AI-SEO tại vigebit.com/news/<slug> (cần tài khoản ADMIN). Hỗ trợ song ngữ EN/VI, Markdown và mục FAQ (tự xuất JSON-LD NewsArticle + FAQPage, RSS, /llms.txt và sitemap.xml ngay lập tức).',
    ),
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: L('URL slug (e.g. "introducing-vibeai-gateway"). Auto-generated from title if omitted.', 'Đường dẫn slug (vd "gioi-thieu-vibeai"). Tự sinh từ tiêu đề nếu bỏ trống.') },
        category: { type: 'string', enum: ['release', 'product', 'guide', 'engineering', 'security'], description: L('Article category.', 'Chuyên mục bài viết.') },
        tags: { type: 'array', items: { type: 'string' }, description: L('SEO tags (up to 10).', 'Thẻ SEO (tối đa 10).') },
        author: { type: 'string', description: L('Author name (default: Vigebit Team).', 'Tên tác giả (mặc định: Vigebit Team).') },
        coverImage: { type: 'string', description: L('Optional HTTPS cover image URL (leave empty for auto 1200x630 OpenGraph card).', 'Link ảnh bìa HTTPS tùy chọn (bỏ trống để tự sinh thẻ OG 1200x630).') },
        published: { type: 'boolean', description: L('true = publish live immediately (default), false = save as draft.', 'true = xuất bản ngay (mặc định), false = lưu bản nháp.') },
        featured: { type: 'boolean', description: L('true = pin as featured hero article on /news.', 'true = ghim bài nổi bật đầu trang /news.') },
        update: { type: 'boolean', description: L('true = update existing article by slug (PATCH) instead of creating new (POST).', 'true = cập nhật bài viết đã có theo slug (PATCH) thay vì tạo mới (POST).') },
        en: {
          type: 'object',
          description: L('English content (recommended for global SEO): { title, summary, body, faqs?: [{ q, a }] }.', 'Nội dung tiếng Anh (khuyên dùng cho SEO quốc tế): { title, summary, body, faqs?: [{ q, a }] }.'),
          properties: {
            title: { type: 'string' },
            summary: { type: 'string' },
            body: { type: 'string' },
            faqs: { type: 'array', items: { type: 'object', properties: { q: { type: 'string' }, a: { type: 'string' } } } },
          },
        },
        vi: {
          type: 'object',
          description: L('Optional Vietnamese content: { title, summary, body, faqs?: [{ q, a }] }.', 'Nội dung tiếng Việt tùy chọn: { title, summary, body, faqs?: [{ q, a }] }.'),
          properties: {
            title: { type: 'string' },
            summary: { type: 'string' },
            body: { type: 'string' },
            faqs: { type: 'array', items: { type: 'object', properties: { q: { type: 'string' }, a: { type: 'string' } } } },
          },
        },
      },
      required: ['en'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'vibegit_migrate',
    title: L('Migrate from Vercel to VibeGit', 'Chuyển dự án từ Vercel sang VibeGit'),
    description: L(
      'Inspect and migrate a Vercel / Next.js project in a folder to VibeGit: adds output: "standalone" (with backup), audits vercel.json, @vercel/* SDKs, Edge Runtime, VERCEL_URL, and classifies .env secrets (Zero-Leak) into .vgit/migration-report.md.',
      'Quét và chuyển dự án Vercel / Next.js sang VibeGit: tự thêm output: "standalone" (có sao lưu), kiểm tra vercel.json, gói @vercel/*, Edge Runtime, VERCEL_URL và phân loại biến .env (không lộ giá trị) vào .vgit/migration-report.md.',
    ),
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', enum: ['vercel'], description: L('Source platform (currently "vercel").', 'Nền tảng nguồn (hiện là "vercel").') },
        dir: MCP_APP_PROPS.dir,
        name: { type: 'string', description: L('Optional app slug override.', 'Tùy chọn đặt lại tên slug của app.') },
        dryRun: { type: 'boolean', description: L('true = audit only without editing files.', 'true = chỉ quét báo cáo, không sửa file.') },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'vibegit_deploy',
    title: L('Deploy to VibeGit', 'Deploy lên VibeGit'),
    description: L(
      'Build locally, then deploy the project folder to VibeGit (same as `vgit deploy`): installs dependencies if missing, builds, packages, loads .env into the Vault on the first deploy, uploads and checks that the app really answers over HTTP. Returns the app link when 🟢 RUNNING. On error → returns the contents of .vgit/last-error.md: fix the code accordingly and call this tool again. May take a few minutes.',
      'Build trên máy rồi deploy thư mục dự án lên VibeGit (giống `vgit deploy`): cài thư viện nếu thiếu, build, đóng gói, nạp .env lên Vault ở lần đầu, tải lên và kiểm tra app trả lời HTTP thật. Trả link app khi 🟢 RUNNING. Lỗi → trả nội dung .vgit/last-error.md: sửa code theo đó rồi gọi lại tool này. Có thể mất vài phút.',
    ),
    inputSchema: {
      type: 'object',
      properties: {
        dir: MCP_APP_PROPS.dir,
        message: { type: 'string', description: L('Version note (like a commit message).', 'Ghi chú phiên bản (như commit message).') },
        subdir: { type: 'string', description: L('Monorepo: subfolder to deploy (e.g. "client"). Required when several subfolders are deployable.', 'Monorepo: thư mục con cần deploy (vd "client"). Bắt buộc khi có nhiều thư mục con deploy được.') },
        reloadEnv: { type: 'boolean', description: L('true = reload .env/.env.local into the Vault (by default only loaded on the first deploy).', 'true = nạp lại .env/.env.local lên Vault (mặc định chỉ nạp ở lần deploy đầu).') },
        skipEnv: { type: 'boolean', description: L('true = do not touch the Vault.', 'true = không đụng tới Vault.') },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'vibegit_last_error',
    title: L('Latest deploy error report', 'Báo cáo lỗi deploy gần nhất'),
    description: L('Read .vgit/last-error.md: failed step, command, key error lines, fix hints, log tail. No file = the latest deploy succeeded.', 'Đọc .vgit/last-error.md: bước lỗi, lệnh, dòng lỗi chính, gợi ý sửa, log cuối. Không có file = lần deploy gần nhất thành công.'),
    inputSchema: { type: 'object', properties: { dir: MCP_APP_PROPS.dir } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_apps',
    title: L('App list', 'Danh sách app'),
    description: L('All apps of the account: link, state (running / sleeping / static), latest deploy.', 'Mọi app của tài khoản: link, trạng thái (đang chạy / ngủ / tĩnh), lần deploy gần nhất.'),
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_resources',
    title: L('Resources & limits', 'Tài nguyên & hạn mức'),
    description: L('Resource tracker: RAM, CPU seconds, build size, database and VibeFiles per app, plus the plan limits (number of apps, storage, RAM/CPU per app).', 'Bảng theo dõi tài nguyên: RAM, giây CPU, dung lượng bản build, CSDL, VibeFiles của từng app, kèm hạn mức của gói (số app, dung lượng, RAM/CPU mỗi app).'),
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_app_status',
    title: L('App status', 'Tình trạng 1 app'),
    description: L('Status of one app: HTTP check of the home page (code + response time), the running build, domains, database, .env variable names, the last few log lines.', 'Tình trạng 1 app: kiểm tra HTTP trang chủ (mã + thời gian phản hồi), bản build đang chạy, tên miền, CSDL, tên các biến .env, vài dòng log cuối.'),
    inputSchema: { type: 'object', properties: { ...MCP_APP_PROPS } },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'vibegit_logs',
    title: L('App logs', 'Log app'),
    description: L('stdout/stderr logs of a Node/Next.js app running on VibeGit (static apps have no logs).', 'Log stdout/stderr của app Node/Next.js đang chạy trên VibeGit (app tĩnh không có log).'),
    inputSchema: { type: 'object', properties: { ...MCP_APP_PROPS, bytes: { type: 'number', description: L('Number of trailing bytes to read (1024..262144, default 32768).', 'Số byte cuối cần đọc (1024..262144, mặc định 32768).') } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_history',
    title: L('Build history', 'Lịch sử bản build'),
    description: L('Saved builds of the app (versionId, commit, time) and the one currently running — use before a rollback.', 'Các bản build đã lưu của app (versionId, commit, thời gian) và bản đang chạy — dùng trước khi rollback.'),
    inputSchema: { type: 'object', properties: { ...MCP_APP_PROPS } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_rollback',
    title: 'Rollback',
    description: L('Switch the app back to an older build instantly (no rebuild). Empty versionId = the previous build. Only do this when the user asks or agrees.', 'Đưa app về 1 bản build cũ ngay lập tức (không build lại). Bỏ trống versionId = bản liền trước. Chỉ làm khi người dùng yêu cầu hoặc đồng ý.'),
    inputSchema: { type: 'object', properties: { ...MCP_APP_PROPS, versionId: { type: 'string', description: L('versionId from vibegit_history.', 'versionId lấy từ vibegit_history.') } } },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: 'vibegit_env_list',
    title: L('List .env variables (Vault)', 'Xem biến .env (Vault)'),
    description: L("Environment variables in the app's Vault (secret values are masked).", 'Danh sách biến môi trường trong Vault của app (giá trị bí mật đã được che).'),
    inputSchema: { type: 'object', properties: { ...MCP_APP_PROPS } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_env_set',
    title: L('Set .env variables (Vault)', 'Đặt biến .env (Vault)'),
    description: L("Encrypt and store environment variables in the app's Vault (AES-256-GCM). Node apps need a redeploy to pick up new values. Never write secrets into code.", 'Mã hóa và lưu biến môi trường vào Vault của app (AES-256-GCM). App Node cần deploy lại để nhận giá trị mới. Không bao giờ ghi secret vào code.'),
    inputSchema: {
      type: 'object',
      properties: { ...MCP_APP_PROPS, vars: { type: 'object', additionalProperties: { type: 'string' }, description: L('KEY: "value" pairs.', 'Các cặp KEY: "giá trị".') } },
      required: ['vars'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'vibegit_db_schema',
    title: L('Database schema', 'Cấu trúc CSDL'),
    description: L("CREATE TABLE of every PostgreSQL table + the app's VibeDB tables, with how to use window.VibeDB — read before writing code that touches data.", 'CREATE TABLE của mọi bảng PostgreSQL + bảng VibeDB của app, kèm cách dùng window.VibeDB — đọc trước khi viết code đụng tới dữ liệu.'),
    inputSchema: { type: 'object', properties: { ...MCP_APP_PROPS } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'vibegit_db_query',
    title: L('Run SQL', 'Chạy SQL'),
    description: L(
      "Run SQL on the app's PostgreSQL database (max 1000 rows, 15 seconds). DROP / TRUNCATE / DELETE-UPDATE without WHERE are blocked until confirmDestructive=true — only set true after the user explicitly agrees.",
      'Chạy SQL trên CSDL PostgreSQL của app (tối đa 1000 dòng, 15 giây). DROP / TRUNCATE / DELETE-UPDATE không WHERE bị chặn cho tới khi confirmDestructive=true — chỉ đặt true sau khi người dùng đồng ý rõ ràng.',
    ),
    inputSchema: {
      type: 'object',
      properties: { ...MCP_APP_PROPS, sql: { type: 'string', description: L('SQL statement.', 'Câu lệnh SQL.') }, confirmDestructive: { type: 'boolean' } },
      required: ['sql'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: 'vibegit_db_create_table',
    title: L('Create database table', 'Tạo bảng CSDL'),
    description: L(
      'Create a database table inside the project automatically (both backed by PostgreSQL): auto-detects static apps (VibeDB table for window.VibeDB) vs Node/Next.js apps (PostgreSQL SQL table). Optionally inserts seedRows and sets VIBEDB_POLICY ("public" for public forms, "rls" for VibeAuth per-user isolation, "read-only" for owner-only writes).',
      'Tự động tạo bảng CSDL trong dự án (đều lưu trên PostgreSQL): tự nhận diện app Static (bảng VibeDB cho window.VibeDB) hay app Node/Next.js (bảng SQL PostgreSQL). Hỗ trợ bơm sẵn seedRows và đặt quyền VIBEDB_POLICY ("public" cho form công khai, "rls" khi có đăng nhập VibeAuth, "read-only" chỉ chủ app ghi).',
    ),
    inputSchema: {
      type: 'object',
      properties: {
        ...MCP_APP_PROPS,
        table: { type: 'string', description: L('Table name (lowercase letters, digits, underscore, e.g. leads, products, orders).', 'Tên bảng (chữ thường, số, gạch dưới, vd leads, products, orders).') },
        columns: {
          type: 'array',
          description: L(
            'Column definitions: either plain names (["fullName", "email", "note"]) or typed objects for PostgreSQL ([{ name: "email", type: "text", required: true, unique: true }]). Types: text, integer, bigint, decimal, boolean, timestamp, date, json, uuid.',
            'Danh sách cột: mảng tên cột (["fullName", "email", "note"]) hoặc object có kiểu cho PostgreSQL ([{ name: "email", type: "text", required: true, unique: true }]). Kiểu hỗ trợ: text, integer, bigint, decimal, boolean, timestamp, date, json, uuid.',
          ),
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  type: { type: 'string' },
                  required: { type: 'boolean' },
                  unique: { type: 'boolean' },
                  default: { type: 'string' },
                },
                required: ['name'],
              },
            ],
          },
        },
        target: {
          type: 'string',
          enum: ['auto', 'vibedb', 'postgres'],
          description: L('Storage target: "auto" (default — VibeDB for static apps, PostgreSQL schema for Node/Next.js), "vibedb", or "postgres".', 'Đích lưu trữ: "auto" (mặc định — VibeDB cho app Static, schema PostgreSQL cho Node/Next.js), "vibedb", hoặc "postgres".'),
        },
        seedRows: {
          type: 'array',
          items: { type: 'object' },
          description: L('Optional sample rows to insert right after creating the table.', 'Dữ liệu mẫu tùy chọn để bơm ngay sau khi tạo bảng.'),
        },
        policy: {
          type: 'string',
          enum: ['public', 'read-only', 'private', 'authenticated', 'rls'],
          description: L('Optional VIBEDB_POLICY to set in Vault for static/VibeDB apps (use "public" for public contact/lead forms, "rls" for VibeAuth apps).', 'Quyền VIBEDB_POLICY tùy chọn đặt trong Vault cho app Static/VibeDB (dùng "public" cho form công khai, "rls" cho app có VibeAuth).'),
        },
      },
      required: ['table'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'vibegit_db_rows',
    title: L('Read or edit table rows', 'Đọc / ghi dòng dữ liệu'),
    description: L(
      'Read, insert, update, or delete rows in a project table (auto-detects VibeDB for static apps vs PostgreSQL schema for Node/Next.js). Deleting rows requires confirmDestructive=true after explicit user confirmation.',
      'Đọc, thêm, sửa hoặc xóa dòng trong bảng của dự án (tự nhận diện VibeDB cho app Static hay PostgreSQL cho Node/Next.js). Xóa dòng yêu cầu confirmDestructive=true sau khi người dùng đồng ý rõ ràng.',
    ),
    inputSchema: {
      type: 'object',
      properties: {
        ...MCP_APP_PROPS,
        table: { type: 'string', description: L('Table name.', 'Tên bảng.') },
        action: { type: 'string', enum: ['list', 'insert', 'update', 'delete'], description: L('Operation: list (default), insert, update, delete.', 'Thao tác: list (mặc định), insert, update, delete.') },
        target: { type: 'string', enum: ['auto', 'vibedb', 'postgres'], description: L('Storage target: auto (default), vibedb, or postgres.', 'Đích lưu: auto (mặc định), vibedb, hoặc postgres.') },
        row: { type: 'object', description: L('Single row to insert, or patch object for update.', '1 dòng cần thêm, hoặc object trường cần sửa khi update.') },
        rows: { type: 'array', items: { type: 'object' }, description: L('Multiple rows to insert.', 'Nhiều dòng cần thêm.') },
        id: { type: 'string', description: L('Row id to update (VibeDB row id or PostgreSQL primary key id).', 'ID dòng cần sửa (id của VibeDB hoặc khóa chính id của PostgreSQL).') },
        ids: { type: 'array', items: { type: 'string' }, description: L('Row ids to delete (requires confirmDestructive=true).', 'Danh sách ID dòng cần xóa (cần confirmDestructive=true).') },
        q: { type: 'string', description: L('Search text for action="list".', 'Từ khóa tìm kiếm cho action="list".') },
        page: { type: 'number', description: L('Page number (1-based).', 'Số trang (bắt đầu từ 1).') },
        size: { type: 'number', description: L('Page size (1..100, default 20).', 'Số dòng mỗi trang (1..100, mặc định 20).') },
        confirmDestructive: { type: 'boolean', description: L('Must be true for action="delete" after user approval.', 'Phải là true cho action="delete" sau khi người dùng đồng ý.') },
      },
      required: ['table'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

const MCP_INSTRUCTIONS = (CLI_LANG === 'vi'
  ? [
      'VibeGit (vigebit.com) host app web do AI tạo: build trên máy người dùng, server chỉ chạy bản build.',
      'App mới từ đầu: vibegit_templates (chọn mẫu hợp nhất) → vibegit_create → sửa nội dung theo yêu cầu (tên thương hiệu, chữ, ảnh) → vibegit_deploy với dir trả về.',
      'Quy trình: vibegit_whoami → vibegit_detect → vibegit_deploy. Deploy lỗi → đọc nội dung lỗi trả về (hoặc vibegit_last_error), sửa code, gọi lại vibegit_deploy tới khi 🟢 RUNNING, rồi gửi link app cho người dùng.',
      'App chạy nhưng lỗi → vibegit_app_status + vibegit_logs. Muốn quay lại bản cũ → vibegit_history rồi vibegit_rollback (hỏi người dùng trước).',
      'Secret (API key…) đặt bằng vibegit_env_set, gọi API ngoài qua window.VibeDB.proxy; không ghi key vào code.',
      'Cơ sở dữ liệu (PostgreSQL & VibeDB): đọc vibegit_db_schema trước; khi cần tạo bảng cho dự án hãy gọi thẳng vibegit_db_create_table (tự nhận diện app Static/VibeDB hay Node/PostgreSQL, hỗ trợ seedRows và policy — đặt policy="public" nếu app có form công khai, hoặc policy="rls" nếu dùng VibeAuth); kiểm tra dữ liệu bằng vibegit_db_rows hoặc vibegit_db_query.',
      'Chuẩn code đầy đủ: file VIBEGIT.md trong dự án (tạo bằng `vgit ai`).',
      'Ngôn ngữ trả lời của các tool theo vgit: mặc định tiếng Anh; đặt VGIT_LANG=vi trong env của MCP server (hoặc chạy `vgit config lang vi`) để dùng tiếng Việt.',
    ]
  : [
      'VibeGit (vigebit.com) hosts AI-built web apps: builds run on the user\'s machine, the server only runs the build output.',
      'New app from scratch: vibegit_templates (pick the best-fitting template) → vibegit_create → edit the content as requested (brand name, text, images) → vibegit_deploy with the returned dir.',
      'Workflow: vibegit_whoami → vibegit_detect → vibegit_deploy. Deploy failed → read the returned error (or vibegit_last_error), fix the code, call vibegit_deploy again until 🟢 RUNNING, then send the app link to the user.',
      'App runs but misbehaves → vibegit_app_status + vibegit_logs. To go back to an older build → vibegit_history then vibegit_rollback (ask the user first).',
      'Set secrets (API keys…) with vibegit_env_set and call external APIs via window.VibeDB.proxy; never write keys into code.',
      'Database (PostgreSQL & VibeDB): read vibegit_db_schema first; whenever the app needs tables, call vibegit_db_create_table directly (auto-detects static VibeDB vs Node/Next.js PostgreSQL, supports seedRows and policy — set policy="public" for public forms or policy="rls" for VibeAuth apps); inspect/seed rows with vibegit_db_rows or vibegit_db_query.',
      'Full coding guide: the VIBEGIT.md file in the project (created by `vgit ai`).',
      'Tools reply in the vgit language: English by default; set VGIT_LANG=vi in the MCP server env (or run `vgit config lang vi`) for Vietnamese.',
    ]
).join('\n');

let mcpMeCache = null;

async function mcpApi(pathname, { method = 'GET', body, timeoutMs = 60_000 } = {}) {
  const creds = readGlobalCredentials();
  if (!creds?.token) throw new McpToolError(L(`This machine is not signed in to VibeGit. Ask the user to run in a terminal: ${VGIT} login --web`, `Máy này chưa đăng nhập VibeGit. Nhờ người dùng chạy trong terminal: ${VGIT} login --web`));
  let r;
  try {
    r = await apiFetch(`${DEFAULT_API.replace(/\/$/, '')}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'X-Vgit-Client': 'mcp',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new McpToolError(L(`Could not connect to the VibeGit API (${DEFAULT_API}): ${err.message}`, `Không kết nối được VibeGit API (${DEFAULT_API}): ${err.message}`));
  }
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) throw new McpToolError(L(`The VibeGit session has expired. Ask the user to run: ${VGIT} login --web`, `Phiên đăng nhập VibeGit đã hết hạn. Nhờ người dùng chạy: ${VGIT} login --web`));
  if (r.status === 403 && data?.code === 'TERMS_REQUIRED') throw new McpToolError(L(`The account has not accepted the terms yet, so it cannot deploy. Ask the user to open: ${data.legalUrl}`, `Tài khoản chưa đồng ý điều khoản nên chưa deploy được. Nhờ người dùng mở: ${data.legalUrl}`));
  if (!r.ok) {
    const e = new McpToolError(String(data.error ?? `HTTP ${r.status}`));
    e.status = r.status;
    e.data = data;
    throw e;
  }
  return data;
}

async function mcpMe() {
  if (mcpMeCache) return mcpMeCache;
  const me = await mcpApi('/api/auth/me');
  if (!me.authenticated || !me.user) throw new McpToolError(L(`The VibeGit session has expired. Ask the user to run: ${VGIT} login --web`, `Phiên đăng nhập VibeGit đã hết hạn. Nhờ người dùng chạy: ${VGIT} login --web`));
  mcpMeCache = me.user;
  return me.user;
}

function mcpDir(args) {
  const dir = path.resolve(String(args?.dir || process.cwd()));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new McpToolError(L(`No such folder: ${dir}`, `Không có thư mục: ${dir}`));
  return dir;
}

/** owner + slug: app truyền vào, hoặc app gắn với thư mục (.vgit/config.json). */
async function mcpTarget(args) {
  const me = await mcpMe();
  const owner = String(me.handle).toLowerCase();
  let slug = String(args?.app ?? '').trim().replace(/\.vgit$/i, '').toLowerCase();
  if (!slug) {
    const cfg = readJsonSafe(path.join(mcpDir(args), '.vgit', 'config.json'));
    slug = String(cfg?.projectSlug ?? '').toLowerCase();
    if (!slug) throw new McpToolError(L('Unknown app: pass "app" (see vibegit_apps) or "dir" pointing to a deployed folder (with .vgit/config.json).', 'Chưa biết app nào: truyền "app" (xem vibegit_apps) hoặc "dir" là thư mục đã deploy (có .vgit/config.json).'));
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug)) throw new McpToolError(L(`Invalid app name: ${slug}`, `Tên app không hợp lệ: ${slug}`));
  return { owner, slug, path: `${encodeURIComponent(owner)}/${encodeURIComponent(slug)}` };
}

const mcpJson = (v) => JSON.stringify(v, null, 2);
const mcpMb = (n) => (!n ? '0 B' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);
const tailLines = (s, n) => s.split(/\r?\n/).filter((l) => l.trim()).slice(-n).join('\n');

/** Chạy chính CLI này ở tiến trình con (output của lệnh không được lẫn vào stdout JSON-RPC). */
function mcpRunCli(cliArgs, cwd, { timeoutMs = 120_000, onLine } = {}) {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(process.execPath, [SELF_PATH, ...cliArgs], {
      cwd,
      env: { ...process.env, VGIT_NO_BROWSER: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      out += L(`\n⛔ Over ${Math.round(timeoutMs / 60000)} minutes — the command was stopped.\n`, `\n⛔ Quá ${Math.round(timeoutMs / 60000)} phút — đã dừng lệnh.\n`);
      child.kill();
    }, timeoutMs);
    const take = (chunk) => {
      const s = chunk.toString('utf8');
      out += s;
      if (out.length > 4_000_000) out = out.slice(-2_000_000);
      if (onLine) for (const l of s.split(/\r?\n/)) if (l.trim()) onLine(stripAnsi(l).trim());
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, out: `${out}\n${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out: stripAnsi(out) });
    });
  });
}

const MCP_HANDLERS = {
  async vibegit_whoami() {
    const creds = readGlobalCredentials();
    if (!creds?.token) return L(`Not signed in. Ask the user to run: ${VGIT} login --web\nAPI: ${DEFAULT_API}`, `Chưa đăng nhập. Nhờ người dùng chạy: ${VGIT} login --web\nAPI: ${DEFAULT_API}`);
    const u = await mcpMe();
    const acc = await mcpApi('/api/auth/access').catch(() => null);
    return mcpJson({
      handle: u.handle,
      role: u.role,
      github: u.github?.username ?? null,
      api: DEFAULT_API,
      canDeploy: acc?.termsAccepted !== false,
      ...(acc?.termsAccepted === false ? { action: L(`The user must accept the terms at ${acc.legalUrl}`, `Người dùng cần đồng ý điều khoản tại ${acc.legalUrl}`) } : {}),
    });
  },

  async vibegit_templates(args) {
    const cat = await fetchTemplateCatalog(args?.lang === 'vi' ? 'vi' : args?.lang === 'en' ? 'en' : CLI_LANG);
    const lines = [L('Basic templates (built into the CLI):', 'Mẫu cơ bản (có sẵn trong CLI):')];
    for (const [k, t] of Object.entries(CREATE_TEMPLATES)) lines.push(`- ${k}: ${t.title} — ${t.description}`);
    if (!cat) {
      lines.push('', L(`(Could not load the template library from ${DEFAULT_API}.)`, `(Không tải được thư viện mẫu từ ${DEFAULT_API}.)`));
      return lines.join('\n');
    }
    const want = String(args?.category ?? '').trim();
    for (const c of cat.categories) {
      if (want && c.id !== want) continue;
      const items = cat.templates.filter((t) => t.category === c.id);
      if (!items.length) continue;
      lines.push('', `${c.title} (${c.id}):`);
      for (const t of items) {
        lines.push(`- ${t.key}: ${t.title} — ${t.description}${t.tables?.length ? ` [VibeDB: ${t.tables.join(', ')}]` : ''} · ${L('preview', 'xem thử')} ${t.previewUrl}`);
      }
    }
    return lines.join('\n');
  },

  async vibegit_create(args, ctx) {
    const key = resolveTemplateName(args?.template) ?? String(args?.template ?? '').trim().toLowerCase();
    if (!key) throw new McpToolError(L(`Missing "template". Basic templates: ${Object.keys(CREATE_TEMPLATES).join(', ')}; more templates: call vibegit_templates.`, `Thiếu "template". Mẫu cơ bản: ${Object.keys(CREATE_TEMPLATES).join(', ')}; thêm mẫu: gọi vibegit_templates.`));
    const rawName = String(args?.name ?? '').trim();
    const slug = slugifyAppName(rawName);
    if (!slug) throw new McpToolError(L('Missing "name" (lowercase ASCII letters, digits, -), e.g. "flower-shop".', 'Thiếu "name" (chữ thường không dấu, số, dấu -), vd "shop-hoa".'));
    const parent = mcpDir(args);
    let res;
    try {
      res = await createFromTemplate(key, path.join(parent, slug), {
        title: args?.title || (slug !== rawName ? rawName : ''),
        lang: args?.lang === 'vi' ? 'vi' : args?.lang === 'en' ? 'en' : CLI_LANG,
      });
    } catch (err) {
      throw new McpToolError(err.message);
    }
    const ai = await writeAiGuide(res.dir).catch(() => false);
    const lines = [
      L(`✅ Created "${res.title}" from template ${key}`, `✅ Đã tạo "${res.title}" từ mẫu ${key}`),
      L(`Folder: ${res.dir}`, `Thư mục: ${res.dir}`),
      `File: ${res.files.join(', ')}${ai ? ', VIBEGIT.md, AGENTS.md, CLAUDE.md' : ''}`,
      res.kind === 'next'
        ? L('Next.js: vibegit_deploy installs dependencies + builds automatically (first time ~1 minute). Run locally: npm install && npm run dev.', 'Next.js: vibegit_deploy tự cài thư viện + build (lần đầu ~1 phút). Chạy thử trên máy: npm install && npm run dev.')
        : L('Static site in public/ (only public/ is uploaded to VibeGit), no build needed. Data uses window.VibeDB (only available when running on VibeGit).', 'Web tĩnh trong public/ (chỉ public/ được đưa lên VibeGit), không cần build. Dữ liệu dùng window.VibeDB (chỉ có khi chạy trên VibeGit).'),
    ];
    if (res.previewUrl) lines.push(L(`Original template: ${res.previewUrl} — the content is a fictional brand: change the name, text, images, phone/address to the user's (see README.md).`, `Mẫu gốc: ${res.previewUrl} — nội dung là thương hiệu hư cấu: đổi tên, chữ, ảnh, SĐT/địa chỉ theo người dùng (xem README.md).`));
    if (!args?.deploy) {
      lines.push('', L(`Next: edit the content as the user asks, then call vibegit_deploy with dir = "${res.dir}".`, `Tiếp theo: sửa nội dung theo yêu cầu người dùng rồi gọi vibegit_deploy với dir = "${res.dir}".`));
      return lines.join('\n');
    }
    const deployed = await MCP_HANDLERS.vibegit_deploy({ dir: res.dir, message: L(`Created from template ${key}`, `Tạo từ mẫu ${key}`) }, ctx);
    return `${lines.join('\n')}\n\n${deployed}`;
  },

  async vibegit_detect(args) {
    const { out } = await mcpRunCli(['detect'], mcpDir(args), { timeoutMs: 60_000 });
    return out.trim() || L('(could not detect the project)', '(không nhận diện được dự án)');
  },

  async vibegit_doctor(args) {
    const dir = mcpDir(args);
    const report = runDoctor(dir, { fix: Boolean(args?.fix) });
    return formatDoctorMarkdown(report);
  },

  async vibegit_news_list(args) {
    const q = args?.q ? `?q=${encodeURIComponent(String(args.q))}` : '';
    const creds = readGlobalCredentials();
    const data = creds?.token
      ? await mcpApi(`/api/admin/news${q}`).catch(() => mcpApi(`/api/news${q}`))
      : await mcpApi(`/api/news${q}`);
    const list = (data.articles || []).map((a) => ({
      slug: a.slug,
      category: a.category,
      published: a.published,
      featured: a.featured,
      publishedAt: a.publishedAt,
      enTitle: a.en?.title,
      viTitle: a.vi?.title,
      url: `/news/${a.slug}`,
    }));
    return mcpJson({ total: list.length, articles: list });
  },

  async vibegit_news_publish(args) {
    await mcpMe();
    const isUpdate = Boolean(args?.update && args?.slug);
    const endpoint = isUpdate ? `/api/admin/news/${encodeURIComponent(String(args.slug))}` : '/api/admin/news';
    const method = isUpdate ? 'PATCH' : 'POST';
    const payload = {
      ...(args?.slug ? { slug: String(args.slug) } : {}),
      ...(args?.category ? { category: String(args.category) } : {}),
      ...(args?.tags ? { tags: args.tags } : {}),
      ...(args?.author ? { author: String(args.author) } : {}),
      ...(args?.coverImage !== undefined ? { coverImage: String(args.coverImage) } : {}),
      ...(typeof args?.published === 'boolean' ? { published: args.published } : {}),
      ...(typeof args?.featured === 'boolean' ? { featured: args.featured } : {}),
      ...(args?.en ? { en: args.en } : {}),
      ...(args?.vi ? { vi: args.vi } : {}),
    };
    const res = await mcpApi(endpoint, { method, body: payload });
    const art = res.article;
    const webBase = DEFAULT_API.replace(/^https?:\/\/api\./i, 'https://');
    return mcpJson({
      ok: true,
      action: isUpdate ? 'updated' : 'created',
      slug: art?.slug,
      published: art?.published,
      url: `${webBase}/news/${art?.slug}`,
      rssUrl: `${webBase}/news/rss.xml`,
      llmsTxtUrl: `${webBase}/llms.txt`,
    });
  },

  async vibegit_migrate(args) {
    const dir = mcpDir(args);
    const from = String(args?.from || 'vercel').toLowerCase();
    if (from !== 'vercel') {
      throw new McpToolError(L(`Unsupported migration source "${from}". Use "vercel".`, `Chưa hỗ trợ nguồn "${from}". Hãy dùng "vercel".`));
    }
    try {
      const res = runVercelMigration(dir, { name: args?.name ? String(args.name) : '', dryRun: Boolean(args?.dryRun) });
      return res.reportMd;
    } catch (err) {
      throw new McpToolError(err.message);
    }
  },

  async vibegit_deploy(args, ctx) {
    const dir = mcpDir(args);
    await mcpMe(); // báo lỗi đăng nhập ngay, trước khi build
    const cliArgs = ['deploy'];
    if (args?.message) cliArgs.push('-m', String(args.message).slice(0, 200));
    if (args?.subdir) cliArgs.push('--dir', String(args.subdir));
    if (args?.skipEnv) cliArgs.push('--no-env');
    else if (args?.reloadEnv) cliArgs.push('--env');
    let lastSent = 0;
    let step = 0;
    const { code, out } = await mcpRunCli(cliArgs, dir, {
      timeoutMs: MCP_DEPLOY_TIMEOUT_MS,
      onLine: (l) => {
        if (Date.now() - lastSent < 3000) return;
        lastSent = Date.now();
        ctx.progress(++step, l.slice(0, 200));
      },
    });
    const appUrl = /(?:Mở app|Open app)\s*:\s*(https?:\/\/\S+)/.exec(out)?.[1] ?? null;
    const running = /🟢 RUNNING/.test(out);
    if (code === 0 && (running || /🟡 HTTP/.test(out))) {
      return [
        running ? L('✅ Deploy done — 🟢 RUNNING', '✅ Deploy xong — 🟢 RUNNING') : L('🟡 Deploy done, the home page returns a 4xx code (the app is still running — check the path / sign-in)', '🟡 Deploy xong, trang chủ trả mã 4xx (app vẫn chạy — kiểm tra đường dẫn / đăng nhập)'),
        appUrl ? L(`App link: ${appUrl}`, `Link app: ${appUrl}`) : null,
        '',
        L('--- Log tail ---', '--- Log cuối ---'),
        tailLines(out, 25),
      ]
        .filter((l) => l !== null)
        .join('\n');
    }
    const errFile = path.join(dir, '.vgit', 'last-error.md');
    const report = fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8') : '';
    throw new McpToolError(
      [
        L(`⛔ Deploy did not succeed (exit code ${code}). Fix the errors from the report below, then call vibegit_deploy again.`, `⛔ Deploy chưa thành công (mã thoát ${code}). Sửa lỗi theo báo cáo dưới rồi gọi lại vibegit_deploy.`),
        '',
        report ? report.slice(0, 16_000) : `${L('--- Log tail ---', '--- Log cuối ---')}\n${tailLines(out, 80)}`,
      ].join('\n'),
    );
  },

  async vibegit_last_error(args) {
    const file = path.join(mcpDir(args), '.vgit', 'last-error.md');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : L('No error: the latest deploy from this folder succeeded (or nothing has been deployed yet).', 'Không có lỗi: lần deploy gần nhất từ thư mục này đã thành công (hoặc chưa deploy lần nào).');
  },

  async vibegit_apps() {
    const me = await mcpMe();
    const r = await mcpApi(`/api/deployments/resources/${encodeURIComponent(me.handle)}`);
    if (!r.apps.length) return L('The account has no apps yet. Deploy with vibegit_deploy.', 'Tài khoản chưa có app nào. Deploy bằng vibegit_deploy.');
    return mcpJson(r.apps.map((a) => ({ app: a.slug, url: a.url, state: a.state, framework: a.framework, lastDeployedAt: a.lastDeployedAt })));
  },

  async vibegit_resources() {
    const me = await mcpMe();
    const r = await mcpApi(`/api/deployments/resources/${encodeURIComponent(me.handle)}`);
    const t = r.totals;
    const lim = (used, limit) => `${mcpMb(used)} / ${limit ? mcpMb(limit) : L('unlimited', 'không giới hạn')}`;
    return mcpJson({
      plan: r.quotaExempt ? L('ADMIN (unlimited)', 'ADMIN (không giới hạn)') : r.plan,
      totals: {
        apps: `${t.apps}${t.maxApps ? ` / ${t.maxApps}` : ''} (${L(`${t.runningApps} running, ${t.sleepingApps} sleeping`, `${t.runningApps} đang chạy, ${t.sleepingApps} đang ngủ`)})`,
        ramNow: mcpMb(t.memoryBytes),
        build: lim(t.buildBytes, t.buildLimitBytes),
        buildHistory: mcpMb(t.historyBytes),
        database: `${mcpMb(t.dbBytes)} · ${t.dbRows} ${L('rows', 'dòng')}`,
        vibeFiles: lim(t.filesBytes, t.filesLimitBytes),
      },
      limitsPerApp: r.limits,
      apps: r.apps.map((a) => ({
        app: a.slug,
        state: a.state,
        ram: a.memoryBytes !== null ? `${mcpMb(a.memoryBytes)}${a.memoryMaxBytes ? ` / ${mcpMb(a.memoryMaxBytes)}` : ''}` : null,
        cpuSecondsTotal: a.cpuUsageSec,
        cpuQuotaPercent: a.cpuQuotaPercent,
        build: mcpMb(a.buildBytes),
        database: a.dbBytes ? `${mcpMb(a.dbBytes)} · ${a.dbRows} ${L('rows', 'dòng')}` : null,
        files: a.filesBytes ? mcpMb(a.filesBytes) : null,
        lastRequestAt: a.lastRequestAt,
      })),
    });
  },

  async vibegit_app_status(args) {
    const t = await mcpTarget(args);
    const o = await mcpApi(`/api/deployments/overview/${t.path}`, { timeoutMs: 30_000 });
    return mcpJson({
      app: `${t.owner}/${t.slug}`,
      url: o.appUrl,
      health: o.health,
      runtime: o.app?.runtime,
      framework: o.app?.framework,
      build: o.production?.build ?? null,
      domains: o.domains,
      worker: o.worker,
      database: {
        schema: o.database?.schemaName,
        postgresTables: (o.database?.postgres?.tables ?? []).map((x) => `${x.name} (${x.rows})`),
        vibedbTables: (o.database?.vibedbTables ?? []).map((x) => `${x.name} (${x.rows})`),
        policy: o.database?.policy,
      },
      envVars: (o.env?.vars ?? []).map((v) => v.key),
      logTail: o.logTail,
    });
  },

  async vibegit_logs(args) {
    const t = await mcpTarget(args);
    const bytes = Math.min(Math.max(Number(args?.bytes) || 32768, 1024), 262144);
    const d = await mcpApi(`/api/deployments/logs/${t.path}?bytes=${bytes}`);
    return d.log || L('(No logs yet — static apps have no logs, or the Node app has not run yet)', '(Chưa có log — app tĩnh không có log, hoặc app Node chưa chạy)');
  },

  async vibegit_history(args) {
    const t = await mcpTarget(args);
    const d = await mcpApi(`/api/deployments/history/${t.path}`);
    return mcpJson({
      live: d.liveVersionId ?? d.liveCommitHash ?? null,
      versions: (d.history ?? []).map((h) => ({ versionId: h.versionId, commit: h.commitHash, message: h.commitMessage, deployedAt: h.deployedAt })),
    });
  },

  async vibegit_rollback(args) {
    const t = await mcpTarget(args);
    const d = await mcpApi('/api/deployments/rollback', { method: 'POST', body: { ownerHandle: t.owner, projectSlug: t.slug, versionId: args?.versionId || undefined } });
    return L(`⏪ Rolled @${t.owner}/${t.slug} back to build ${d.restored?.versionId ?? ''} #${d.restored?.commitHash ?? ''} ("${d.restored?.commitMessage ?? ''}").\nApp link: ${d.appUrl || d.liveArtifactUrl || ''}`, `⏪ Đã đưa @${t.owner}/${t.slug} về bản ${d.restored?.versionId ?? ''} #${d.restored?.commitHash ?? ''} ("${d.restored?.commitMessage ?? ''}").\nLink app: ${d.appUrl || d.liveArtifactUrl || ''}`);
  },

  async vibegit_env_list(args) {
    const t = await mcpTarget(args);
    const d = await mcpApi(`/api/deployments/env/${t.path}`);
    if (!d.vars?.length) return L('The Vault has no variables yet. Use vibegit_env_set.', 'Vault chưa có biến nào. Dùng vibegit_env_set.');
    return mcpJson(d.vars.map((v) => ({ key: v.key, value: v.maskedValue, secret: v.isSecret })));
  },

  async vibegit_env_set(args) {
    const t = await mcpTarget(args);
    const vars = args?.vars && typeof args.vars === 'object' && !Array.isArray(args.vars) ? args.vars : null;
    const keys = vars ? Object.keys(vars) : [];
    if (!keys.length) throw new McpToolError(L('Missing "vars": { "KEY": "value" }.', 'Thiếu "vars": { "KEY": "giá trị" }.'));
    for (const k of keys) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new McpToolError(L(`Invalid variable name: ${k}`, `Tên biến không hợp lệ: ${k}`));
    await mcpApi(`/api/deployments/env/${t.path}`, { method: 'PUT', body: { vars: Object.fromEntries(keys.map((k) => [k, String(vars[k])])) } });
    return L(`🔐 Encrypted and stored ${keys.length} variable(s) in the Vault of @${t.owner}/${t.slug}: ${keys.join(', ')}.\nNode/Next.js apps: redeploy (vibegit_deploy) to pick up the new values.`, `🔐 Đã mã hóa và lưu ${keys.length} biến vào Vault của @${t.owner}/${t.slug}: ${keys.join(', ')}.\nApp Node/Next.js: deploy lại (vibegit_deploy) để nhận giá trị mới.`);
  },

  async vibegit_db_schema(args) {
    const t = await mcpTarget(args);
    const d = await mcpApi(`/api/deployments/data/${t.path}/pg/ai-schema`);
    return d.markdown || mcpJson({ schemaName: d.schemaName, ddl: d.ddl });
  },

  async vibegit_db_query(args) {
    const t = await mcpTarget(args);
    const sql = String(args?.sql ?? '');
    if (!sql.trim()) throw new McpToolError(L('Missing "sql".', 'Thiếu "sql".'));
    try {
      const d = await mcpApi(`/api/deployments/data/${t.path}/pg/query`, { method: 'POST', body: { sql, confirm: args?.confirmDestructive === true } });
      if (d.columns?.length) return mcpJson({ rowCount: d.rowCount, truncated: d.truncated, columns: d.columns.map((c) => c.name), rows: d.rows });
      return `✓ ${(d.statements ?? []).map((s) => `${s.command}${s.rowCount !== null ? ` ${s.rowCount}` : ''}`).join(', ')} · ${d.durationMs} ms`;
    } catch (err) {
      if (err.status === 409 && err.data?.code === 'needs_confirm') {
        throw new McpToolError(
          L(`⚠️ This SQL may delete data (${(err.data.destructive || []).join(', ')}) and cannot be undone. Ask the user; only after they explicitly agree, call again with confirmDestructive: true.`, `⚠️ SQL này có thể xóa dữ liệu (${(err.data.destructive || []).join(', ')}) và không hoàn tác được. Hỏi người dùng; chỉ khi họ đồng ý rõ ràng mới gọi lại với confirmDestructive: true.`),
        );
      }
      if (err.data?.hint) err.message += L(`\nHint: ${err.data.hint}`, `\nGợi ý: ${err.data.hint}`);
      throw err;
    }
  },

  async vibegit_db_create_table(args) {
    const t = await mcpTarget(args);
    const table = String(args?.table ?? '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(table)) {
      throw new McpToolError(L('Invalid "table" name: use lowercase letters, digits and underscores starting with a letter (e.g. leads, orders).', 'Tên "table" không hợp lệ: chỉ dùng chữ thường, số và dấu _, bắt đầu bằng chữ (vd leads, orders).'));
    }
    const rawCols = Array.isArray(args?.columns) ? args.columns : [];
    const reqTarget = String(args?.target ?? 'auto').trim().toLowerCase();
    let mode = reqTarget === 'vibedb' || reqTarget === 'postgres' ? reqTarget : 'auto';
    let currentPolicy = null;
    if (mode === 'auto') {
      const meta = await mcpApi(`/api/deployments/data/${t.path}`);
      mode = meta.runtime === 'node-standalone' ? 'postgres' : 'vibedb';
      currentPolicy = meta.policy ?? null;
    }

    const seedRows = Array.isArray(args?.seedRows) ? args.seedRows.filter((r) => r && typeof r === 'object' && !Array.isArray(r)) : [];
    let created = true;
    let sqlPreview = '';

    if (mode === 'postgres') {
      const pgCols = rawCols.map((c) => {
        if (typeof c === 'string') return { name: c.trim().toLowerCase(), type: 'text' };
        return {
          name: String(c?.name ?? '').trim().toLowerCase(),
          type: String(c?.type ?? 'text').trim().toLowerCase(),
          required: Boolean(c?.required),
          unique: Boolean(c?.unique),
          ...(c?.default !== undefined ? { default: String(c.default) } : {}),
        };
      }).filter((c) => c.name);
      try {
        const res = await mcpApi(`/api/deployments/data/${t.path}/pg/tables`, { method: 'POST', body: { name: table, columns: pgCols } });
        sqlPreview = String(res.sql ?? '');
      } catch (err) {
        if (err.status === 409) created = false;
        else throw err;
      }
      let seeded = 0;
      for (const row of seedRows) {
        await mcpApi(`/api/deployments/data/${t.path}/pg/tables/${encodeURIComponent(table)}/rows`, { method: 'POST', body: { row } });
        seeded += 1;
      }
      return [
        created
          ? L(`✓ Created PostgreSQL table "${table}" in @${t.owner}/${t.slug}.`, `✓ Đã tạo bảng PostgreSQL "${table}" trong @${t.owner}/${t.slug}.`)
          : L(`ℹ️ PostgreSQL table "${table}" already exists in @${t.owner}/${t.slug}.`, `ℹ️ Bảng PostgreSQL "${table}" đã tồn tại trong @${t.owner}/${t.slug}.`),
        sqlPreview ? `\`\`\`sql\n${sqlPreview}\n\`\`\`` : '',
        seeded > 0 ? L(`• Seeded ${seeded} row(s).`, `• Đã thêm ${seeded} dòng dữ liệu mẫu.`) : '',
        L(`• Connect from Node/Next.js via process.env.DATABASE_URL.`, `• App Node/Next.js truy cập qua process.env.DATABASE_URL.`),
      ].filter(Boolean).join('\n');
    }

    // Static / VibeDB (backed by PostgreSQL)
    const vibeCols = rawCols
      .map((c) => (typeof c === 'string' ? c.trim() : String(c?.name ?? '').trim()))
      .filter(Boolean);
    try {
      await mcpApi(`/api/deployments/data/${t.path}/tables`, { method: 'POST', body: { name: table, columns: vibeCols } });
    } catch (err) {
      if (err.status === 409) created = false;
      else throw err;
    }

    let seeded = 0;
    if (seedRows.length > 0) {
      const ins = await mcpApi(`/api/deployments/data/${t.path}/tables/${encodeURIComponent(table)}/rows`, { method: 'POST', body: { rows: seedRows } });
      seeded = Number(ins.inserted ?? seedRows.length);
    }

    const reqPolicy = String(args?.policy ?? '').trim().toLowerCase();
    let appliedPolicy = currentPolicy;
    if (['public', 'read-only', 'private', 'authenticated', 'rls'].includes(reqPolicy)) {
      await mcpApi(`/api/deployments/env/${t.path}`, { method: 'PUT', body: { vars: { VIBEDB_POLICY: reqPolicy } } });
      appliedPolicy = reqPolicy;
    }

    return [
      created
        ? L(`✓ Created VibeDB table "${table}" (PostgreSQL-backed) in @${t.owner}/${t.slug}.`, `✓ Đã tạo bảng VibeDB "${table}" (lưu trên PostgreSQL) trong @${t.owner}/${t.slug}.`)
        : L(`ℹ️ VibeDB table "${table}" already exists in @${t.owner}/${t.slug}.`, `ℹ️ Bảng VibeDB "${table}" đã tồn tại trong @${t.owner}/${t.slug}.`),
      vibeCols.length ? L(`• Columns: ${['id', ...vibeCols.filter((c) => c !== 'id')].join(', ')}`, `• Cột: ${['id', ...vibeCols.filter((c) => c !== 'id')].join(', ')}`) : '',
      seeded > 0 ? L(`• Seeded ${seeded} row(s).`, `• Đã thêm ${seeded} dòng dữ liệu mẫu.`) : '',
      appliedPolicy ? L(`• Access policy (VIBEDB_POLICY): ${appliedPolicy}${appliedPolicy === 'read-only' ? ' (visitors can read; set policy="public" or "rls" if visitors should submit forms)' : ''}`, `• Quyền truy cập (VIBEDB_POLICY): ${appliedPolicy}${appliedPolicy === 'read-only' ? ' (khách chỉ đọc; truyền policy="public" hoặc "rls" nếu cần khách gửi form)' : ''}`) : '',
      L(`• Use in HTML/JS: await window.VibeDB.from('${table}').select() / .insert({ ... })`, `• Dùng trong HTML/JS: await window.VibeDB.from('${table}').select() / .insert({ ... })`),
    ].filter(Boolean).join('\n');
  },

  async vibegit_db_rows(args) {
    const t = await mcpTarget(args);
    const table = String(args?.table ?? '').trim();
    if (!table || !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(table)) {
      throw new McpToolError(L('Invalid or missing "table".', 'Thiếu hoặc sai tên "table".'));
    }
    const action = String(args?.action ?? 'list').trim().toLowerCase();
    const reqTarget = String(args?.target ?? 'auto').trim().toLowerCase();
    let mode = reqTarget === 'vibedb' || reqTarget === 'postgres' ? reqTarget : 'auto';
    if (mode === 'auto') {
      const meta = await mcpApi(`/api/deployments/data/${t.path}`);
      mode = meta.runtime === 'node-standalone' ? 'postgres' : 'vibedb';
    }
    const encTable = encodeURIComponent(table);

    if (action === 'list') {
      const params = new URLSearchParams();
      if (args?.page) params.set('page', String(args.page));
      params.set('size', String(Math.min(100, Math.max(1, Number(args?.size) || 20))));
      if (args?.q) params.set('q', String(args.q));
      const base = mode === 'postgres' ? `/api/deployments/data/${t.path}/pg/tables/${encTable}/rows` : `/api/deployments/data/${t.path}/tables/${encTable}/rows`;
      const d = await mcpApi(`${base}?${params.toString()}`);
      return mcpJson({ target: mode, table, total: d.total, page: d.page, size: d.size, columns: d.columns, rows: d.rows });
    }

    if (action === 'insert') {
      const list = Array.isArray(args?.rows) ? args.rows : args?.row && typeof args.row === 'object' ? [args.row] : [];
      if (!list.length) throw new McpToolError(L('Provide "row" or "rows" to insert.', 'Cần truyền "row" hoặc "rows" để thêm.'));
      if (mode === 'postgres') {
        const inserted = [];
        for (const row of list) {
          const r = await mcpApi(`/api/deployments/data/${t.path}/pg/tables/${encTable}/rows`, { method: 'POST', body: { row } });
          inserted.push(r.row ?? row);
        }
        return L(`✓ Inserted ${inserted.length} row(s) into PostgreSQL table "${table}".`, `✓ Đã thêm ${inserted.length} dòng vào bảng PostgreSQL "${table}".`);
      }
      const r = await mcpApi(`/api/deployments/data/${t.path}/tables/${encTable}/rows`, { method: 'POST', body: { rows: list } });
      return L(`✓ Inserted ${r.inserted ?? list.length} row(s) into VibeDB table "${table}".`, `✓ Đã thêm ${r.inserted ?? list.length} dòng vào bảng VibeDB "${table}".`);
    }

    if (action === 'update') {
      const id = String(args?.id ?? '').trim();
      const patch = args?.row && typeof args.row === 'object' && !Array.isArray(args.row) ? args.row : null;
      if (!id || !patch) throw new McpToolError(L('Update requires "id" and "row" (patch object).', 'Sửa dòng cần truyền "id" và "row" (các trường cần sửa).'));
      if (mode === 'postgres') {
        await mcpApi(`/api/deployments/data/${t.path}/pg/tables/${encTable}/rows`, { method: 'PATCH', body: { key: { id }, patch } });
      } else {
        await mcpApi(`/api/deployments/data/${t.path}/tables/${encTable}/rows/${encodeURIComponent(id)}`, { method: 'PATCH', body: { patch } });
      }
      return L(`✓ Updated row "${id}" in "${table}".`, `✓ Đã cập nhật dòng "${id}" trong bảng "${table}".`);
    }

    if (action === 'delete') {
      const ids = Array.isArray(args?.ids) ? args.ids.map((x) => String(x)).filter(Boolean) : args?.id ? [String(args.id)] : [];
      if (!ids.length) throw new McpToolError(L('Provide "ids" (or "id") to delete.', 'Cần truyền "ids" (hoặc "id") để xóa.'));
      if (args?.confirmDestructive !== true) {
        throw new McpToolError(
          L(`⚠️ Deleting ${ids.length} row(s) from "${table}" cannot be undone. Ask the user first; only after they explicitly agree, call again with confirmDestructive: true.`, `⚠️ Xóa ${ids.length} dòng khỏi bảng "${table}" không thể hoàn tác. Hỏi người dùng trước; chỉ khi họ đồng ý rõ ràng mới gọi lại với confirmDestructive: true.`),
        );
      }
      if (mode === 'postgres') {
        const r = await mcpApi(`/api/deployments/data/${t.path}/pg/tables/${encTable}/rows/delete`, { method: 'POST', body: { keys: ids.map((id) => ({ id })) } });
        return L(`✓ Deleted ${r.deleted ?? ids.length} row(s) from PostgreSQL table "${table}".`, `✓ Đã xóa ${r.deleted ?? ids.length} dòng khỏi bảng PostgreSQL "${table}".`);
      }
      const r = await mcpApi(`/api/deployments/data/${t.path}/tables/${encTable}/rows/delete`, { method: 'POST', body: { ids } });
      return L(`✓ Deleted ${r.deleted ?? ids.length} row(s) from VibeDB table "${table}".`, `✓ Đã xóa ${r.deleted ?? ids.length} dòng khỏi bảng VibeDB "${table}".`);
    }

    throw new McpToolError(L(`Unsupported action "${action}". Use list, insert, update, or delete.`, `Không hỗ trợ action "${action}". Dùng list, insert, update hoặc delete.`));
  },
};

const MCP_ADMIN_ONLY_TOOLS = new Set(['vibegit_news_list', 'vibegit_news_publish']);
const MCP_VISIBLE_TOOLS =
  process.env.VGIT_ADMIN_TOOLS === '1'
    ? MCP_TOOLS
    : MCP_TOOLS.filter((t) => !MCP_ADMIN_ONLY_TOOLS.has(t.name));

async function cmdMcp(args) {
  if (args[0] === 'install' || args[0] === 'config') return cmdMcpInstall(args.slice(1));
  // Mọi console.log trong tiến trình này phải đi stderr: stdout dành riêng cho JSON-RPC
  console.log = (...a) => console.error(...a);
  console.info = console.log;
  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const replyError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  async function handle(msg) {
    const { id, method, params } = msg ?? {};
    const isRequest = id !== undefined && id !== null;
    if (method === 'initialize') {
      const asked = params?.protocolVersion;
      return reply(id, {
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'vibegit', title: 'VibeGit', version: MCP_SERVER_VERSION },
        instructions: MCP_INSTRUCTIONS,
      });
    }
    if (!isRequest) return; // notifications/initialized, notifications/cancelled…
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, { tools: MCP_VISIBLE_TOOLS });
    if (method === 'resources/list') return reply(id, { resources: [] });
    if (method === 'prompts/list') return reply(id, { prompts: [] });
    if (method === 'tools/call') {
      const name = params?.name;
      const fn = MCP_HANDLERS[name];
      if (!fn) return replyError(id, -32602, L(`No such tool: ${name}`, `Không có tool: ${name}`));
      const token = params?._meta?.progressToken;
      const ctx = {
        progress: (n, message) => {
          if (token !== undefined) send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: n, message } });
        },
      };
      try {
        const text = await fn(params?.arguments ?? {}, ctx);
        return reply(id, { content: [{ type: 'text', text: String(text) }] });
      } catch (err) {
        const text = err instanceof McpToolError || err instanceof VgitAbort ? err.message : L(`Error: ${err?.message ?? err}`, `Lỗi: ${err?.message ?? err}`);
        return reply(id, { content: [{ type: 'text', text }], isError: true });
      }
    }
    return replyError(id, -32601, L(`Not supported: ${method}`, `Không hỗ trợ: ${method}`));
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set();
  let closed = false;
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return replyError(null, -32700, L('Invalid JSON', 'JSON không hợp lệ'));
    }
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      const p = handle(m)
        .catch((err) => m?.id !== undefined && replyError(m.id, -32603, err?.message ?? String(err)))
        .finally(() => {
          pending.delete(p);
          if (closed && pending.size === 0) process.exit(0);
        });
      pending.add(p);
    }
  });
  // stdin đóng = agent tắt server: trả nốt các lệnh đang chạy rồi thoát
  rl.on('close', () => {
    closed = true;
    if (pending.size === 0) process.exit(0);
  });
  console.error(L(`[vgit mcp] VibeGit MCP server ${MCP_SERVER_VERSION} ready (stdio) — API ${DEFAULT_API}`, `[vgit mcp] VibeGit MCP server ${MCP_SERVER_VERSION} sẵn sàng (stdio) — API ${DEFAULT_API}`));
}

/**
 * vgit mcp install — gắn MCP server VibeGit vào AI agent:
 *  • dự án hiện tại: .mcp.json (Claude Code) + .cursor/mcp.json (Cursor)
 *  • --global: thêm ~/.codex/config.toml (Codex), ~/.gemini/antigravity/mcp_config.json (Antigravity), ~/.cursor/mcp.json
 *  • --print: chỉ in cấu hình, không ghi file
 */
function cmdMcpInstall(args) {
  // Gọi thẳng node + file CLI (đường dẫn tuyệt đối): chạy được cả khi agent không thấy PATH / vgit.cmd
  const server = { command: process.execPath, args: [SELF_PATH, 'mcp'] };
  const env = ENV_API ? { VGIT_API_URL: ENV_API } : undefined;
  const entry = env ? { ...server, env } : server;
  const results = [];

  const mergeJson = (file, label) => {
    let cur = {};
    if (fs.existsSync(file)) {
      try {
        cur = JSON.parse(fs.readFileSync(file, 'utf8') || '{}');
      } catch {
        results.push(L(`  ⚠️ ${label}: ${file} is not valid JSON — skipped, edit it by hand using the snippet below`, `  ⚠️ ${label}: ${file} không phải JSON hợp lệ — bỏ qua, sửa tay theo đoạn mẫu bên dưới`));
        return;
      }
    }
    const before = JSON.stringify(cur.mcpServers?.vibegit ?? null);
    cur.mcpServers = { ...(cur.mcpServers ?? {}), vibegit: entry };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(cur, null, 2)}\n`, 'utf8');
    const state = before === 'null' ? L('added', 'đã thêm') : before === JSON.stringify(entry) ? L('already there', 'đã có sẵn') : L('updated', 'đã cập nhật');
    results.push(`  • ${label.padEnd(13)} ${state}: ${file}`);
  };

  const tomlStr = (s) => JSON.stringify(String(s));
  const upsertCodex = (file) => {
    const block = [
      '[mcp_servers.vibegit]',
      `command = ${tomlStr(server.command)}`,
      `args = [${server.args.map(tomlStr).join(', ')}]`,
      ...(env ? [`env = { VGIT_API_URL = ${tomlStr(ENV_API)} }`] : []),
      'startup_timeout_sec = 20',
      'tool_timeout_sec = 1200',
    ].join('\n');
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const re = /\[mcp_servers\.vibegit\][\s\S]*?(?=\n\[|$)/;
    const had = re.test(old);
    const next = had ? old.replace(re, block) : `${old.replace(/\s*$/, '')}${old.trim() ? '\n\n' : ''}${block}\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, next, 'utf8');
    results.push(`  • ${'Codex'.padEnd(13)} ${had ? L('updated', 'đã cập nhật') : L('added', 'đã thêm')}: ${file}`);
  };

  const global = args.includes('--global');
  const onlyPrint = args.includes('--print');
  if (!onlyPrint) {
    mergeJson(path.join(CWD, '.mcp.json'), 'Claude Code');
    mergeJson(path.join(CWD, '.cursor', 'mcp.json'), 'Cursor');
    if (global) {
      mergeJson(path.join(os.homedir(), '.cursor', 'mcp.json'), L('Cursor (user)', 'Cursor (máy)'));
      mergeJson(path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json'), 'Antigravity');
      upsertCodex(path.join(os.homedir(), '.codex', 'config.toml'));
    }
  }

  console.log(L(`\n🔌 [vgit mcp] VibeGit MCP server — ${MCP_VISIBLE_TOOLS.length} tools: create app, deploy, errors, logs, resources, rollback, .env, DB & SQL`, `\n🔌 [vgit mcp] MCP server VibeGit — ${MCP_VISIBLE_TOOLS.length} tool: tạo app, deploy, lỗi, log, tài nguyên, rollback, .env, CSDL & SQL`));
  if (results.length) console.log(results.join('\n'));
  if (!global && !onlyPrint) console.log(L('  (add --global to set it up for Codex, Antigravity and Cursor machine-wide)', '  (thêm --global để gắn cho Codex, Antigravity và Cursor trên toàn máy)'));
  console.log(L(`\nOther agents (Claude Desktop, Windsurf…): add to the "mcpServers" section of the MCP config file:\n${JSON.stringify({ vibegit: entry }, null, 2)}`, `\nAgent khác (Claude Desktop, Windsurf…): thêm vào mục "mcpServers" trong file cấu hình MCP:\n${JSON.stringify({ vibegit: entry }, null, 2)}`));
  console.log(L(`\nClaude Code for every project on this machine:\n  claude mcp add --scope user vibegit -- "${server.command}" "${SELF_PATH}" mcp`, `\nClaude Code cho mọi dự án trên máy:\n  claude mcp add --scope user vibegit -- "${server.command}" "${SELF_PATH}" mcp`));
  console.log(L('\nThe MCP tools answer in the vgit language (English by default). For Vietnamese: add "env": { "VGIT_LANG": "vi" } to the server entry, or run `vgit config lang vi`.', '\nCác tool MCP trả lời theo ngôn ngữ của vgit (mặc định tiếng Anh). Muốn tiếng Việt: thêm "env": { "VGIT_LANG": "vi" } vào cấu hình server, hoặc chạy `vgit config lang vi`.'));
  console.log(L('\nRestart the agent, then ask: "deploy this app to VibeGit".', '\nKhởi động lại agent rồi nhờ: "deploy app này lên VibeGit".'));
  if (!readGlobalCredentials()?.token) console.log(L(`\n⚠️  This machine is not signed in to VibeGit — run first: ${VGIT} login --web`, `\n⚠️  Máy này chưa đăng nhập VibeGit — chạy trước: ${VGIT} login --web`));
  console.log('');
}

/** vgit config [lang [en|vi]] — cài đặt lưu ở ~/.vibegit/config.json (giữ các khóa khác, vd apiUrl). */
function cmdConfig(args) {
  const [key, value] = args;
  const cfg = readGlobalConfig();
  if (!key) {
    console.log(L('VibeGit CLI settings', 'Cài đặt VibeGit CLI') + ` (${GLOBAL_CONFIG_FILE}):`);
    console.log(`  lang   = ${cfg.lang ?? L('(not set, default: en)', '(chưa đặt, mặc định: en)')}  ${L('→ in use', '→ đang dùng')}: ${CLI_LANG}`);
    console.log(`  apiUrl = ${cfg.apiUrl ?? L('(not set)', '(chưa đặt)')}  ${L('→ in use', '→ đang dùng')}: ${DEFAULT_API}`);
    return;
  }
  if (key !== 'lang') abort(L(`⛔ Unknown setting "${key}". Usage: ${VGIT} config lang en|vi`, `⛔ Không có cài đặt "${key}". Cú pháp: ${VGIT} config lang en|vi`));
  if (!value) {
    console.log(CLI_LANG);
    return;
  }
  const lang = String(value).trim().toLowerCase();
  if (lang !== 'en' && lang !== 'vi') abort(L(`⛔ Unsupported language "${value}". Use: en or vi`, `⛔ Không hỗ trợ ngôn ngữ "${value}". Dùng: en hoặc vi`));
  fs.mkdirSync(GLOBAL_VGIT_DIR, { recursive: true });
  fs.writeFileSync(GLOBAL_CONFIG_FILE, JSON.stringify({ ...cfg, lang }, null, 2), 'utf8');
  console.log(lang === 'vi' ? `✓ Đã đặt ngôn ngữ vgit: tiếng Việt (${GLOBAL_CONFIG_FILE})` : `✓ vgit language set to English (${GLOBAL_CONFIG_FILE})`);
  if (VGIT_LANG_ENV && !VGIT_LANG_ENV.startsWith(lang)) {
    console.log(lang === 'vi'
      ? `  Lưu ý: biến VGIT_LANG=${VGIT_LANG_ENV} trong môi trường vẫn được ưu tiên.`
      : `  Note: VGIT_LANG=${VGIT_LANG_ENV} in your environment still takes precedence.`);
  }
}

let lastAppUrl;

const [subcmd, ...rest] = CLI_ARGS;

if (subcmd === 'login') {
  cmdLogin(rest).catch((err) => {
    console.error(L('CLI login error:', 'Lỗi đăng nhập CLI:'), err.message);
    process.exit(1);
  });
} else if (subcmd === 'whoami') {
  cmdWhoami().catch((err) => {
    console.error(L('Account check error:', 'Lỗi kiểm tra tài khoản:'), err.message);
    process.exit(1);
  });
} else if (subcmd === 'logout') {
  cmdLogout();
} else if (subcmd === 'install') {
  cmdInstall(rest);
} else if (subcmd === 'deploy') {
  cmdDeploy(rest).catch(onTopError('deploy'));
} else if (subcmd === 'ci-deploy') {
  cmdCiDeploy().catch((err) => {
    if (!(err instanceof VgitAbort)) console.error(L(`ci-deploy error: ${err.message}`, `Lỗi ci-deploy: ${err.message}`));
    process.exit(1);
  });
} else if (subcmd === 'doctor') {
  cmdDoctor(rest);
} else if (subcmd === 'detect') {
  printDetection(detectProject(path.resolve(CWD, fs.existsSync(CONFIG_FILE) ? readConfig().targetDir || '.' : '.')));
  console.log('');
} else if (subcmd === 'create' || subcmd === 'new') {
  cmdCreate(rest).catch(onTopError('create'));
} else if (subcmd === 'migrate') {
  cmdMigrate(rest).catch(onTopError('migrate'));
} else if (subcmd === 'init') {
  cmdInit(rest).catch(onTopError('init'));
} else if (subcmd === 'ai') {
  cmdAi().catch(onTopError('ai'));
} else if (subcmd === 'commit') {
  cmdCommit(rest).catch(onTopError('commit'));
} else if (subcmd === 'push') {
  cmdPush(rest).catch(onTopError('push'));
} else if (subcmd === 'vault' || subcmd === 'scan') {
  cmdVault(subcmd === 'scan' ? ['scan', ...rest] : rest).catch(onTopError('vault'));
} else if (subcmd === 'history') {
  cmdHistory().catch((err) => {
    console.error(L('Error fetching history:', 'Lỗi lấy lịch sử:'), err.message);
    process.exit(1);
  });
} else if (subcmd === 'rollback') {
  cmdRollback(rest).catch((err) => {
    console.error(L('Rollback error:', 'Lỗi rollback:'), err.message);
    process.exit(1);
  });
} else if (subcmd === 'env') {
  cmdEnv(rest).catch((err) => {
    console.error(L('.env management error:', 'Lỗi quản lý .env:'), err.message);
    process.exit(1);
  });
} else if (subcmd === 'logs') {
  cmdLogs().catch((err) => {
    console.error(L('⛔ Error:', '⛔ Lỗi:'), err.message);
    process.exit(1);
  });
} else if (subcmd === 'db') {
  cmdDb(rest).catch((err) => {
    console.error(L('⛔ Database error:', '⛔ Lỗi CSDL:'), err.message);
    process.exit(1);
  });
} else if (subcmd === 'mcp') {
  cmdMcp(rest).catch((err) => {
    console.error(L('⛔ MCP error:', '⛔ Lỗi MCP:'), err.message);
    process.exit(1);
  });
} else if (subcmd === 'config' || subcmd === 'lang') {
  try {
    cmdConfig(subcmd === 'lang' ? ['lang', ...rest] : rest);
  } catch (err) {
    if (!(err instanceof VgitAbort)) throw err;
  }
} else if (subcmd === 'status') {
  cmdStatus();
} else {
  if (['package.json', 'index.html'].some((f) => fs.existsSync(path.join(CWD, f)))) showProjectHere();
  console.log(L(`
VibeGit CLI (vgit) — Build locally, upload to VibeGit, 0% server CPU

New app from a template (landing, blog, crud, form, nextjs):
  ${VGIT_COL} create                      List templates and pick one
  ${VGIT_COL} create <template> [app-name] Create folder app-name/ from a template (--deploy: deploy right away)
  ${VGIT_COL} migrate --from vercel        Audit & convert a Vercel/Next.js project + .env for VibeGit (--dry-run, --push-env, --deploy)

Quick start (inside the project folder):
  ${VGIT_COL} whoami                      Check sign-in + detect the project (framework, build, .env)
  ${VGIT_COL} deploy                      One command: load .env the first time → install deps → build → package → upload → check it runs
  ${VGIT_COL} deploy -m "message"         Same, with a version note (--env: reload .env, --no-env: skip it)
  ${VGIT_COL} doctor [--fix] [--strict]   Pre-deploy health check (standalone, pdfkit, .env, ports…) & auto-fix with --fix
  ${VGIT_COL} ai                          Write the VibeGit guide for AI agents (VIBEGIT.md + AGENTS.md + CLAUDE.md)
  An error at any step → details are written to .vgit/last-error.md for the AI to read and fix.

AI agents (Claude Code, Codex, Cursor, Antigravity…) use VibeGit through MCP:
  ${VGIT_COL} mcp install [--global]      Set up the VibeGit MCP server for agents (deploy, errors, logs, resources, rollback, .env, SQL)
  ${VGIT_COL} mcp                         Run the MCP server (stdio) — agents start it, no need to run by hand

Setup (once per machine):
  vgit install [--api <url>]             Add vgit to PATH (Windows: lets you type .\\vgit.cmd in any folder)

Language (English by default, Vietnamese available):
  --lang en|vi                           Language for this command (works with any command)
  VGIT_LANG=en|vi                        Environment variable (e.g. in the MCP server config)
  vgit config lang en|vi                 Save the language for this machine (~/.vibegit/config.json)

All commands:
  vgit login                             Sign in from the terminal (saved in ~/.vibegit/credentials.json)
  vgit login --web                       Sign in through the browser (like vercel login)
  vgit login --token <vgit_ci_...>       Passwordless sign-in for CI/CD pipelines
  vgit ci-deploy                         (In GitHub Actions) build + deploy via OIDC — the "Deploy this repo" button
  vgit whoami                            Show the account signed in on this machine
  vgit logout                            Sign out & delete the saved session
  vgit init <user> <app-name> [dir] [--ci] [--ai] Create the config (+ GitHub Actions with --ci, AI guide with --ai)
  vgit commit -m "<message>" [--build]   Package the built files + *.sql locally
  vgit commit -m "..." --no-sql            App manages its own database: don't package/run SQL on VibeGit
  vgit push                              Upload the build to VibeGit & run it now
  vgit history                           List the 5 latest artifact snapshots
  vgit logs                              Show logs of the running Node/Next.js app
  vgit rollback [versionId]              Instantly restore a previous build (1-second rollback)
  vgit vault scan [--json]               Find hard-coded API keys in the source (runs automatically before commit/push/deploy)
  vgit vault fix [--dry-run] [--yes]     One command: load keys into .vault (AES-256-GCM), then replace them with process.env / window.VibeDB.proxy
  vgit db tables | schema | history      App PostgreSQL tables / CREATE TABLE for AI / SQL log
  vgit db query "SELECT ..." [--yes]     Run SQL on the app database (--json for agents, --yes for data-deleting statements)
`, `
VibeGit CLI (vgit) — Build trên máy, tải lên VibeGit, 0% CPU server

App mới từ mẫu (landing, blog, crud, form, nextjs):
  ${VGIT_COL} create                      Xem danh sách mẫu và chọn
  ${VGIT_COL} create <mau> [ten-app]      Tạo thư mục ten-app/ từ mẫu (--deploy: deploy luôn)

Dùng nhanh (đứng trong thư mục dự án):
  ${VGIT_COL} whoami                      Kiểm tra đăng nhập + nhận diện dự án (framework, build, .env)
  ${VGIT_COL} deploy                      1 lệnh: nạp .env lần đầu → cài thư viện → build → đóng gói → tải lên → kiểm tra chạy
  ${VGIT_COL} deploy -m "noi dung"        Như trên, kèm ghi chú phiên bản (--env: nạp lại .env, --no-env: bỏ qua)
  ${VGIT_COL} doctor [--fix] [--strict]   Kiểm tra sức khỏe app (standalone, pdfkit, .env, cổng cứng…) & tự vá lỗi với --fix
  ${VGIT_COL} ai                          Ghi hướng dẫn chuẩn VibeGit cho AI agent (VIBEGIT.md + AGENTS.md + CLAUDE.md)
  Lỗi ở bất kỳ bước nào → ghi chi tiết vào .vgit/last-error.md để AI đọc và sửa.

AI agent (Claude Code, Codex, Cursor, Antigravity…) dùng VibeGit qua MCP:
  ${VGIT_COL} mcp install [--global]      Gắn MCP server VibeGit cho agent (deploy, lỗi, log, tài nguyên, rollback, .env, SQL)
  ${VGIT_COL} mcp                         Chạy MCP server (stdio) — agent tự gọi, không cần chạy tay

Cài đặt (1 lần cho máy):
  vgit install [--api <url>]             Thêm vgit vào PATH (Windows: cho phép gõ .\\vgit.cmd ở mọi thư mục)

Ngôn ngữ (mặc định tiếng Anh, có tiếng Việt):
  --lang en|vi                           Ngôn ngữ cho lệnh này (dùng với mọi lệnh)
  VGIT_LANG=en|vi                        Biến môi trường (vd trong cấu hình MCP server)
  vgit config lang en|vi                 Lưu ngôn ngữ cho máy này (~/.vibegit/config.json)

Lệnh chi tiết:
  vgit login                             Đăng nhập CMD (lưu vĩnh viễn tại ~/.vibegit/credentials.json)
  vgit login --web                       Đăng nhập qua trình duyệt (giống vercel login)
  vgit login --token <vgit_ci_...>       Đăng nhập không cần mật khẩu cho CI/CD Pipeline
  vgit ci-deploy                         (Trong GitHub Actions) build + deploy bằng OIDC — nút "Deploy repo này"
  vgit whoami                            Xem tài khoản đang đăng nhập trong CMD
  vgit logout                            Đăng xuất & xóa phiên lưu trên máy
  vgit init <user> <ten-app> [dir] [--ci] [--ai] Khởi tạo cấu hình (+ GitHub Actions với --ci, hướng dẫn AI với --ai)
  vgit commit -m "<noi-dung>" [--build]  Đóng gói file đã build + *.sql trên Local
  vgit commit -m "..." --no-sql            App tự quản CSDL riêng: không đóng gói/chạy SQL trên VibeGit
  vgit push                              Đẩy bản build lên VibeGit & Chạy ngay
  vgit history                           Xem danh sách 5 snapshot artifact gần nhất
  vgit logs                              Xem log của app Node/Next.js đang chạy
  vgit rollback [versionId]              Khôi phục tức thì bản build trước đó (1-second rollback)
  vgit vault scan [--json]               Tìm API key viết cứng trong mã nguồn (tự chạy trước commit/push/deploy)
  vgit vault fix [--dry-run] [--yes]     1 lệnh: nạp key lên .vault (AES-256-GCM) rồi thay bằng process.env / window.VibeDB.proxy
  vgit db tables | schema | history      Xem bảng PostgreSQL của app / CREATE TABLE cho AI / nhật ký SQL
  vgit db query "SELECT ..." [--yes]     Chạy SQL trên CSDL của app (--json cho agent, --yes cho lệnh xóa dữ liệu)
`));
}

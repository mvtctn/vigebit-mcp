# vigebit — Official Vigebit CLI & MCP Server

[![Vigebit MCP Server](https://glama.ai/mcp/servers/mvtctn/vigebit-mcp/badges/score.svg)](https://glama.ai/mcp/servers/mvtctn/vigebit-mcp)

Deploy full-stack **Next.js** and **static/SPA** apps straight from your terminal or AI coding agent (**Antigravity, Claude Code, Cursor, Windsurf, Codex**) with **Artifact-First builds** (0 server build minutes), **encrypted `.vault`**, **PostgreSQL & PostgreSQL-backed VibeDB** (unified plan quota up to 10 GB), **VibeAuth** zero-config end-user login, **VibeFiles**, and **20 native MCP tools** with auto-backup & `AI / MCP` audit logging.

## Try Online on Glama

View the official [Vigebit MCP Server listing on Glama](https://glama.ai/mcp/servers/mvtctn/vigebit-mcp) to:
- Browse all 20 built-in tools and inspect the server's quality & security score
- Test the server directly in your browser using [Glama MCP Inspector](https://glama.ai/mcp/inspector)

## Quick Start

```bash
# 1. Authenticate in your browser (1-time setup)
npx vigebit login --web

# 2. Scaffold a new project (optional: landing, blog, crud, form, nextjs)
npx vigebit create nextjs my-app
cd my-app

# 3. Build locally, verify SQL, and deploy live
npx vigebit deploy
```

## Connect to AI Coding Agents (MCP)

Install automatically into **Claude Code, Cursor, Codex, and Antigravity**:

```bash
npx vigebit mcp install --global
```

Or add directly to your MCP JSON configuration:

```json
{
  "mcpServers": {
    "vigebit": {
      "command": "npx",
      "args": ["-y", "vigebit", "mcp"]
    }
  }
}
```

## MCP Tools (20 Built-in Tools)

| Category | Tools | Purpose |
| :--- | :--- | :--- |
| **Account & Project** | `vibegit_whoami`, `vibegit_detect`, `vibegit_apps`, `vibegit_app_status`, `vibegit_resources` | Check login, inspect framework/build/DB, monitor live status & plan quotas |
| **Scaffold & Migrate** | `vibegit_templates`, `vibegit_create`, `vibegit_doctor`, `vibegit_migrate` | Create apps from templates, run 10 pre-deploy health checks (`fix: true`), or migrate from Vercel |
| **Deploy & Operate** | `vibegit_deploy`, `vibegit_last_error`, `vibegit_logs`, `vibegit_history`, `vibegit_rollback` | Build locally & deploy to HTTPS, read runtime logs, and 1-second rollback (requires confirmation) |
| **Encrypted Vault** | `vibegit_env_list`, `vibegit_env_set` | AES-256-GCM `.env` Vault management (secrets are never exposed in plaintext) |
| **PostgreSQL & VibeDB** | `vibegit_db_schema`, `vibegit_db_create_table`, `vibegit_db_rows`, `vibegit_db_query` | Inspect schemas, auto-create tables + seed rows + set `VIBEDB_POLICY`, read/edit rows, and run SQL with destructive guardrails, automatic pre-delete backups & `AI / MCP` audit logs |

## Key CLI Commands

| Command | Description |
| :--- | :--- |
| `npx vigebit login --web` | Browser device-flow sign-in |
| `npx vigebit create <template> <name>` | Scaffold an offline starter (`landing`, `blog`, `crud`, `form`, `nextjs`) or library template |
| `npx vigebit migrate --from vercel` | Audit & migrate a Vercel / Next.js + `.env` project to Vigebit in 1 command |
| `npx vigebit doctor --fix` | Run 10 pre-deploy health checks & auto-fix common VPS pitfalls |
| `npx vigebit deploy` | Build locally, preflight SQL, upload artifact, and go live |
| `npx vigebit env set KEY=value` | Store encrypted secrets in `.vault` (Zero-Leak) |
| `npx vigebit db schema` / `db query` | Inspect PostgreSQL & VibeDB schemas or run safe SQL queries |
| `npx vigebit rollback` | Roll back to a previous deployment in seconds |
| `npx vigebit logs` | Stream production runtime logs |

## Links

- Website: [https://vigebit.com](https://vigebit.com)
- MCP Guide: [https://vigebit.com/guide/mcp](https://vigebit.com/guide/mcp)
- Support: [https://vigebit.com/support](https://vigebit.com/support)
- Privacy Policy: [https://vigebit.com/privacy](https://vigebit.com/privacy)

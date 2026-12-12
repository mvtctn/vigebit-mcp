---
name: vigebit-deploy
description: Deploy Next.js, Vite, React, and static web apps to Vigebit with built-in PostgreSQL & VibeDB tables, encrypted .vault secrets, VibeAuth, VibeFiles, Vercel migration, logs, and instant rollbacks via the Vigebit MCP server.
---

# Vigebit Deployment & Database Skill

Use this skill whenever the user wants to deploy an app to Vigebit (`vigebit.com`), migrate a Vercel project, configure `.env` secrets, create or manage PostgreSQL / VibeDB tables, inspect runtime logs, or roll back a release.

## Recommended Autonomous Workflow

1. **Check session & project type**:
   - Call `vibegit_whoami` to verify authentication (if not logged in, instruct the user to run `npx vigebit login --web`).
   - Call `vibegit_detect` on the project directory (or `vibegit_create` / `vibegit_templates` if starting a brand-new app).
2. **Pre-deploy health check**:
   - For Next.js apps, ensure `output: "standalone"` is enabled in `next.config.*` and bind to `process.env.PORT || 3000`.
   - When migrating from Vercel, run `vibegit_migrate` first to audit `vercel.json` / `@vercel/*` SDKs and classify `.env` keys safely.
   - Run `vibegit_doctor` (with `fix: true` when safe) before deploying.
3. **Secrets & Environment (`.vault`)**:
   - Never commit plaintext secrets. Push runtime secrets via `vibegit_env_set` so they are encrypted with AES-256-GCM inside `.vault`.
4. **Database (PostgreSQL & VibeDB)**:
   - Both static (`window.VibeDB`) and full-stack (`DATABASE_URL`) apps are backed by PostgreSQL sharing the plan's unified Database quota.
   - Use `vibegit_db_create_table` to create tables + optional seed rows (`allowPublicWrites: true` for public contact/lead forms on static apps).
   - Use `vibegit_db_rows` (`list`, `insert`, `update`, `delete`) for safe row operations and `vibegit_db_query` for PostgreSQL SQL. Always ask for user confirmation before setting `confirmDestructive: true`.
5. **Deploy & Verify**:
   - Call `vibegit_deploy` to build locally (0% server build CPU) and push the artifact live on HTTPS (`*.vigebit.app` or custom domain).
   - If runtime issues occur, inspect `vibegit_logs` / `vibegit_last_error`, fix locally, or recover instantly with `vibegit_rollback`.

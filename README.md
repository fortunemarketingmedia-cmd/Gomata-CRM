# Gomata Vision CRM

Production-oriented GRE and sales CRM with a separated React frontend, Express backend, and PostgreSQL persistence.

## Project structure

```text
Gomata-CRM/
├── frontend/          React, Vite, pages, components and styles
│   ├── src/
│   ├── package.json
│   └── vite.config.ts
├── backend/           Express API, authentication and PostgreSQL migrations
│   ├── src/
│   ├── .env
│   ├── package.json
│   └── tsconfig.json
├── package.json       Workspace commands for both applications
└── package-lock.json  Locked dependencies for all workspaces
```

The backend uses PostgreSQL exclusively. There is no SQLite, JSON-file, browser-local, or in-memory application database. Automated integration tests also use a dedicated real PostgreSQL database (`gomata_crm_test`).

## Local setup

Requirements: Node.js 20.18–22, npm 10+, and PostgreSQL (client tools of the same major version for backups).

```bash
cp backend/.env.example backend/.env
npm install
npm run dev
```

Configure `backend/.env` with the real database connection:

```env
PORT=4001
DATABASE_URL=postgresql://gomata_user:password@127.0.0.1:5433/gomata_crm
```

Open `http://127.0.0.1:5173`.

The root development command starts two independent processes:

- Frontend: `http://127.0.0.1:5173`
- Backend API: `http://127.0.0.1:4001`
- Health check through the frontend proxy: `http://127.0.0.1:5173/api/health`

The services can also be started separately:

```bash
npm run dev:backend
npm run dev:frontend
```

Vite reads `frontend/.env` and proxies `/api` to `VITE_API_PROXY_TARGET`. PostgreSQL credentials remain only in `backend/.env` and are never exposed to the frontend.

## Database

The backend refuses to start when `DATABASE_URL` is missing or PostgreSQL is unavailable. Schema changes are versioned migrations in `backend/src/migrations/` and are recorded in the `schema_migrations` table. Each migration runs once, inside a transaction, under an advisory lock, and its checksum is verified on every start. Restarting the server never rewrites lead sources, pipeline stages, settings or any other record.

Set `SEED_ADMIN_EMAIL` and a strong `SEED_ADMIN_PASSWORD` before the first launch. The administrator is created only when no administrator exists. In production, the seed password is mandatory.

Database commands (run from the repository root, they read `backend/.env`):

```bash
npm run db:migrate --workspace backend              # apply pending migrations
npm run db:migrate --workspace backend -- --status  # list applied and pending migrations
npm run db:backup --workspace backend               # pg_dump to backups/ with a SHA-256 and a row fingerprint
npm run db:verify-backup --workspace backend        # restore the newest backup into a scratch database and compare
npm run db:restore --workspace backend -- --file <backup.dump> --target <new_database>
npm run db:fingerprint --workspace backend -- --save <file>     # snapshot of every table
npm run db:fingerprint --workspace backend -- --compare <file>  # prove nothing changed
npm run db:repair-restart-damage --workspace backend            # dry run; add -- --apply to fix
```

Restore and backup verification need PostgreSQL client tools of the same major version as the server (`PG_BIN_DIR`) and, for creating scratch databases, `DATABASE_ADMIN_URL`. Take a backup before any manual data change.

Integration tests require a separate PostgreSQL database owned by the Gomata database role:

```bash
createdb --owner=gomata_user gomata_crm_test
npm test
```

Set `TEST_DATABASE_URL` in `backend/.env` if the test database uses a different server or name. Tests reset only that dedicated test database and never modify `gomata_crm`.

## Roles and security

Access is decided on the server. `backend/src/security/policy.ts` maps every API route to a permission and denies anything not listed; `backend/src/security/permissions.ts` defines what each role (Administrator, Manager, GRE Executive, Sales Executive) can do, and channel partners use a separate portal session. Staff can additionally be limited to selected projects. Administrators manage staff, project access, set-up and reset links and sessions under Settings, Staff & access, and every sensitive operation is recorded in the append-only audit log (Settings, Audit log).

Sessions are httpOnly, SameSite=Strict cookies whose tokens are stored only as hashes. Sessions expire after `SESSION_DAYS` or `SESSION_IDLE_MINUTES` of inactivity and are revoked when a password changes or an account is disabled or its role or project access changes. Accounts lock for `LOGIN_LOCKOUT_MINUTES` after `MAX_FAILED_LOGINS` failed sign-ins. Password reset links are single use and expire after `PASSWORD_RESET_MINUTES`. Configure `SMTP_URL` and `MAIL_FROM` so reset links can be e-mailed.

Aadhaar numbers are always masked in API responses and PAN numbers are masked except for users who manage KYC. Uploaded documents are checked by content (PDF, JPEG, PNG, WebP) and size, and are only downloadable by users who can see the related record.

## Verification

```bash
npm run lint
npm run typecheck
npm test
npm run build
npm run check   # all of the above
```

The test suite covers authentication, lockout, idle expiry, logout, password reset for staff and partners, CSRF and CORS, staff administration, the role and project permission matrix, record-level access to leads, bookings, payments and documents, public form data leaks, audit log immutability, migrations preserving data across restarts, duplicate-free reminders, role-scoped lead access, duplicate prevention, serial generation, imports, analytics, settings, pipeline transitions, rescheduling, public QR capture and PostgreSQL constraints.

## Production

Configure `backend/.env` with a dedicated least-privilege PostgreSQL role, the real HTTPS `APP_ORIGIN`, a strong `SEED_ADMIN_PASSWORD`, and TLS settings required by the database provider.

```bash
npm ci
npm run check
npm start
```

`npm run build` produces `frontend/dist` and `backend/dist`. The production backend serves the compiled frontend and API from one origin, avoiding cross-origin cookie problems. Run it behind an HTTPS reverse proxy, restrict PostgreSQL network access, and schedule encrypted PostgreSQL backups with periodic restore tests.

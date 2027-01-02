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

Requirements: Node.js 24 LTS (recommended and verified; 20.18 or later is accepted), npm 10+, and PostgreSQL (client tools of the same major version for backups).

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

Access is decided on the server. `backend/src/security/policy.ts` maps every API route to a permission and denies anything not listed; `backend/src/security/permissions.ts` defines what each role (Admin, Employee, Receptionist, Salesperson) can do, and channel partners use a separate portal session. Staff can additionally be limited to selected projects. Administrators manage staff, project access, set-up and reset links and sessions under Settings, Users & access, and every sensitive operation is recorded in the append-only audit log (Settings, Audit log).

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

### Required before go-live

1. `NODE_ENV=production`. This turns on Secure cookies, HSTS, the content security policy and the production checks below.
2. `APP_ORIGIN` (and `PARTNER_APP_ORIGIN` if the partner portal has its own address) set to the real HTTPS addresses. Only these origins pass CORS and CSRF checks.
3. A dedicated least-privilege PostgreSQL role in `DATABASE_URL`, `DATABASE_SSL=true` when the database is remote, and the database closed to the public network.
4. An HTTPS reverse proxy in front of `npm start`, with `TRUST_PROXY` set to match it so rate limits and audit entries see real client addresses.
5. SMTP configured (below), so password reset and account set-up links are e-mailed.
6. Scheduled, encrypted, off-site backups (`npm run db:backup --workspace backend`) and a periodic restore drill (`db:verify-backup`).
7. The administrator password changed from any default (below).

```bash
npm ci
npm run check
npm start
```

`npm run build` produces `frontend/dist` and `backend/dist`. The production backend serves the compiled frontend and API from one origin, avoiding cross-origin cookie problems.

### Default administrator credentials

Outside production, an empty database gets `admin@gomatavision.com` with the development password `Gomata@123` so the app can be tried locally. In production:

- The first launch refuses to start unless `SEED_ADMIN_PASSWORD` is set to a strong password (10+ characters, letters and numbers) that is not one of the published defaults.
- Sign-in with a published default password (`Gomata@123`, `change-this-before-production`) is refused for every staff and partner account, even one that still has it, and the attempt is audited. Such an account must use "Forgot password?" (needs SMTP), or have its password changed under Settings > Account before the switch to production.
- The published defaults can never be chosen as a new password.

### SMTP (password reset and set-up e-mails)

Set two variables in `backend/.env` and restart:

```env
SMTP_URL=smtps://USERNAME:PASSWORD@smtp.example.com:465
MAIL_FROM="Gomata Vision CRM <no-reply@yourdomain.com>"
```

- Use `smtps://` with port 465, or `smtp://` with port 587 (STARTTLS). URL-encode special characters in the username and password.
- Use a sending service account (for example Google Workspace app password, Amazon SES, SendGrid or Zoho) and authorise the sending domain with SPF and DKIM so mail is not marked as spam.
- Without `SMTP_URL`, development servers print the e-mail in the server log. In production, staff "Forgot password?" requests show the same neutral message but no e-mail is sent; administrators can still create one-time set-up and reset links under Settings > Staff & access and hand them over.
- Check: sign out, use "Forgot password?" for a test account, and confirm the e-mail arrives and the link works once.

### Supported Node.js version

Use Node.js 24 LTS in production. The full check (lint, typecheck, tests, build) is verified on Node 24.11.1. `package.json` accepts 20.18 to 24; Node 20 reached end of life in April 2026, so do not deploy on it.

### Planned dependency upgrade: zod 4

`npm audit` reports one remaining advisory: zod 3 can use excessive memory when validating very large arrays. Exposure is low because request bodies are size-limited before validation. The fix is zod 4, a breaking upgrade that touches every validation schema (error formatting and some methods changed), so it is scheduled as its own change:

1. `npm install --save-exact zod@4 --workspace backend`
2. Update schemas flagged by `npm run typecheck`, and the error formatting in `backend/src/http.ts`.
3. Run `npm run check` and the manual test checklist.

## Accounts and sign-in

Everyone signs in at `/login`, and their own dashboard opens:

| Account | Created by an Admin in | Opens |
| --- | --- | --- |
| Admin | Settings, Users & access | Business dashboard and every module |
| Employee | Settings, Users & access | Own tasks, calendar and work updates |
| Receptionist | Settings, Users & access | Employee features, enquiry registration and QR |
| Salesperson | Settings, Users & access | Employee features, own leads, follow-ups, plots and booking requests |
| Channel partner | Channel Partners (with an email and password) | `/partner-portal` |

There is no public registration for staff. One email address can belong to a
staff member or to a channel partner, not both.

## Staff licences (migrations 004 and 005)

Four internal roles: Admin, Employee, Receptionist, Salesperson. Migration 005
retires Super Admin: its accounts and seats become Admin, and Admins manage all
staff, licence limits, integrations and the audit log.
Channel partners and anonymous public QR submissions do not consume seats.
Active accounts consume one seat in their role. Deactivation releases the seat;
reactivation and role changes require available capacity. An Admin manages
limits under Staff licences, or adds a seat while creating a user. Existing active usage is the initial limit for
each category; new categories start at zero.
No automatic billing or subscription is included.

Before upgrading a populated database, review existing Administrator and GRE
accounts and set the GRE mapping for the migration:

- `LEGACY_ADMIN_MAPPING` is no longer needed. Every former Administrator and
  Manager becomes an Admin with full control; review Manager accounts first.
- `LEGACY_GRE_ROLE=SALESPERSON` retains sales-lead access for GRE accounts;
  `RECEPTIONIST` restricts them to enquiry intake. Review existing assignments
  before selecting this option. Existing user IDs and business records remain.

The migration refuses to proceed without the GRE choice when GRE accounts exist, retains original role
mapping history and revokes existing staff sessions. Back up and verify the
database before deployment. No production migration is run by the test suite.

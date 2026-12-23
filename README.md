# Northrop Grumman Audit Tool (NGAT)

**3.1.3 development line · December 2026**

NGAT supports scheduling, planning, conducting and approving audits, managing findings and evidence, and reporting on the results. It also includes FOE, risk analysis, reference administration and improvement tracking.

**New maintainer? Start with [NGAT-HANDOFF.md](NGAT-HANDOFF.md).** It explains the release history, source map, business rules, recurring support cases, decisions still open and checks to run when changing behavior.

| Need | Guide |
| --- | --- |
| Current workflow, architecture and maintenance decisions | [Engineering handoff](NGAT-HANDOFF.md) |
| Data model, environment boundaries, read-only diagnostics and upgrade sequence | [Database architecture](DATABASE-ARCHITECTURE.md) |
| Program, SDS and WS workbook processing | [Import guide](tools/IMPORTS.md) |
| Hosted runtime, OAuth2 Proxy and environment details | [OpenShift notes](OPENSHIFT-NGAT.md) |
| Release-by-release implementation record | [Version history](VERSION-HISTORY.md) |
| User-facing release page | [VersionHistory.jsx](src/VersionHistory.jsx) |

This repository documents source behavior. Check the actual running image and database independently. The current development version is not a production deployment record.

## Current architecture

- React 19, Vite, HashRouter, MUI, React Hook Form and react-select provide the UI. Begin at [src/main.jsx](src/main.jsx).
- Express in [mssqlserver.js](mssqlserver.js) hosts the API and serves the built frontend in production mode. [serverRoutes.js](serverRoutes.js) also registers specialized readers through [foeAuditRoutes.js](foeAuditRoutes.js).
- SQL Server supplies two connections, audit/FOE and roster. [environment-config.js](environment-config.js) maps runtime `NGAT_ENV` to the audit schema. [auditAccess.js](auditAccess.js) contains shared permission decisions. Endpoint-specific restrictions also apply.
- The hosted design uses OpenShift with a separate authentication proxy and Entra identity resolution. See [entraIdentity.js](entraIdentity.js) and [Dockerfile](Dockerfile). Windows/IIS deployment guidance belongs to the 2.x history.
- Nodemailer supports workflow notifications. Multer handles evidence uploads. Report workbooks, PDF views and metrics exports have separate presentation paths.

## Local development

Use the project’s compatible Node/npm toolchain and lockfile. The Vite toolchain in this generation expects a recent Node release such as 22.12+ on the Node 22 line. Review [package.json](package.json) and the target container before changing versions.

1. Install dependencies from the project root with `npm ci` in an appropriate local checkout.
2. Supply approved local configuration. Set `NGAT_ENV=dev` explicitly. The workstation loader gives the repository-root `.env` final precedence for defined keys. Inspect [runtime-env.js](runtime-env.js) before troubleshooting conflicts with local overrides. Never commit actual credentials, tokens or employee-specific values.
3. Provide audit connection keys `auditserver`, `auditdb`, `audituser`, `auditpassword` and roster keys `server`, `database`, `user`, `password`. Check SMTP, public link origin and local identity requirements in the [runtime guide](OPENSHIFT-NGAT.md). If no authorized database is available, begin with isolated tests.
4. Confirm the intended database has the required [transitions](DATABASE-ARCHITECTURE.md#upgrade-sequence). For a 3.1.2 database moving to 3.1.3 review [the complete 3.1.3 script](sql/3.1.3-auditor-view-access.sql), including the nullable certification date. Do not use a schema copy as a routine startup step.
5. Start the backend with `npm run server`. Start `npm run dev` in another terminal. Open the address Vite prints. [vite.config.js](vite.config.js) proxies `/api` and `/testheaders` to localhost port 3001. If the local API port changes, check the proxy target as well.
6. Confirm `/api/environment` reports the intended mode and schema, then check `/api/current-user`. Never assume a development session suppresses all mail. Use synthetic records and an approved test transport for actions with notifications.

## Checks and scripts

Run the narrowest checks that exercise the change. [Regression scenarios](NGAT-HANDOFF.md#regression-scenarios) cover cross-page behavior. Inspect fixtures and environment dependencies before running unfamiliar tests.

```bash
npm run test:identity
npm run test:reports
npm run test:exports
node --test tests/auditorViewAccess.test.js tests/repeatSchedule.test.js
node --test tests/improvementRoutes.test.js tests/metricsCategories.test.js
```

`npm run test:exports` includes the workbook tests and needs the project dependencies. Other available checks include `npm run lint` and, where appropriate for the task, `npm run build`. A local build creates `dist/`. `npm run preview` serves the built frontend for inspection. It does not establish deployed identity or API behavior. `npm start` runs the Node server. `npm run prod` is a diagnostic lifecycle script in this revision. Do not substitute it for the container entrypoint.

For a smoke check, confirm the correct environment and identity, then exercise one affected route with an authorized test role. Check both allowed and denied cases for permissions. Verify a persisted change through a new read when writes are authorized. A passing frontend render cannot validate a migration or prove an email arrived.

## Maintaining the documentation

- Update [VERSION-HISTORY.md](VERSION-HISTORY.md) with developer-facing changes and the precise SQL path. Keep user-facing changes concise in [src/VersionHistory.jsx](src/VersionHistory.jsx).
- Keep [the handoff](NGAT-HANDOFF.md) current when field meanings, approval behavior, access rules or outstanding decisions change.
- Update the data guide for schema or mapping changes, the import guide for workbook behavior and the runtime guide for operational changes.
- Label legacy material by version. Omit personal identifiers, credentials, live records and internal screenshots from examples.

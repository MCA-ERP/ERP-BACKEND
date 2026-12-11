# Operating My Class Assist

What to do, how often, and how to check it. Written so a person who did not build the system can follow it.

## 1. Environments
| | Purpose | Database | Who can reach it |
|---|---|---|---|
| Production | real schools | production Supabase project | the public |
| Staging | rehearse every release and the cross-school probe | a **separate** Supabase project, seeded with two fake schools | the team |

Never point staging at the production database. Release order: merge → staging → run the checks below → production.

## 2. Before every release (staging)
1. CI is green (type check, lint, tests, build, audit, and the cross-school scan).
2. `node db/migrate.js --dry-run`, then apply on staging.
3. Cross-school probe: seed two schools, sign in as school A, fill `tenant-probe.json` (see `src/test/tenant-live.test.ts`), run `TENANT_PROBE=tenant-probe.json npm test`. Every probe must pass.
4. Load check: `scripts/load/README.md` (rehearse on staging, never on production).
5. Click through: sign-in, add a student, mark attendance, collect a fee, bulk-upload 1,000 students, sign-out, for each portal.

## 3. Backups and the restore drill (monthly, and before launch)
- Turn on daily backups and point-in-time recovery in Supabase (Pro plan or higher). Confirm the retention (at least 7 days).
- **Drill:** restore the latest backup into a new, empty Supabase project, point a staging backend at it, sign in as a test school admin, and open the student list. Write down the date, how long it took, and anything that failed. A backup that has never been restored is not a backup.
- Keep a copy of the environment variables (not in git) in the team's password manager.

## 4. Watching it
- **Uptime:** a monitor (UptimeRobot, Better Stack or similar) on `GET /health` every minute, alerting by SMS and email to two people.
- **Errors:** set `SENTRY_DSN`; alert on any new error and on error spikes. Reports are scrubbed of personal data (see `src/lib/monitor.ts`).
- **Logs:** in production the API writes one JSON line per event and per request (`LOG_FORMAT=json`, the default when `NODE_ENV=production`). Every response carries `X-Request-Id`; when a school reports a problem, ask for the time and search the id. Emails, numbers and quoted values are blanked from log text.
- **Cost / capacity:** watch database CPU and connections in Supabase; alert above 70% for 10 minutes.

## 5. If something goes wrong
1. Say so on the status channel; note the time.
2. Find the request id (response header or the error page) and search the logs.
3. Roll back the release if it began with a deploy; otherwise switch the school to read-only (subscription status action) while you fix.
4. Suspected data exposure: stop, preserve logs, follow the notification duty in the privacy policy (the DPDP Act requires telling the board and affected people), and do not delete anything.
5. Write a short note afterwards: what happened, why, what changes.

## 6. Penetration test
Commission one from an outside firm before the first paying school, and again yearly. Give them staging, two seeded schools and the API list. Fix every high finding before launch.

# Load test

Only this machine or a staging host. `loadtest.mjs` refuses any other address and sends GET requests only.

## On this machine, no real data

Starts a stand-in for Supabase (`mock-supabase.mjs`) and the API pointed at it, then runs three scenarios.

```
node scripts/load/run-local.mjs --vus 200 --duration 20 --instances 1 --out result.json
```

| Scenario | What it does |
|---|---|
| `auth` | Signed-in `GET /api/v1/auth/me` as fast as possible, per-person limits off |
| `student` | One student's fee dues in a school of 2000, as fast as possible, limits off |
| `one_address` | 200 people behind one address, one request a second each, limits as shipped |

The stand-in waits 20 ms per call (`MOCK_LATENCY_MS`) and does no database work. Use the results to compare versions
of the API; they do not say how many users a real deployment can carry.

## Against staging

Needs access tokens of test accounts (one per line) and, ideally, a list of GET paths. The host must be marked as
staging, UAT, QA or similar and be repeated in `--staging-host`. Make sure that host does not use the production
database.

```
node scripts/load/loadtest.mjs --target https://HOST --staging-host HOST --tokens tokens.txt --paths paths.txt --vus 100 --duration 60
```

All requests come from your one address, so `API_IP_LIMIT_PER_MINUTE` on staging applies. Do not commit token files.

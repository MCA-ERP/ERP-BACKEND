# Running the API under load

## Settings

| Variable | Default | What it does |
|---|---|---|
| `WEB_CONCURRENCY` | 1 | Worker processes on one server. Start with the number of CPU cores, if memory allows. |
| `API_REPLICAS` | 1 | Servers running the API. Set it to the real number on every server. |
| `REDIS_URL` | empty | `redis://` or `rediss://`. Needed once there is more than one server. |
| `TRUST_PROXY` | empty | `true` behind a load balancer or proxy you control. Without it every caller has the proxy's address. |
| `DISABLE_SCHEDULER` | empty | `true` on every server except one. |
| `API_USER_LIMIT_PER_MINUTE` | 300 | Per signed-in person, from any address. |
| `API_ANON_LIMIT_PER_MINUTE` | 300 | Per address, for requests without a valid sign-in. |
| `API_IP_LIMIT_PER_MINUTE` | 12000 | Everything from one address. Raise it if one school behind one address is larger than this allows. |
| `AUTH_CACHE_TTL_SECONDS` | 10 | How long a checked sign-in is reused (0 to 60). |

The sign-in limit (30 attempts in 15 minutes) is still **per address**, so a school behind one address shares it.

## One server, several processes

Set `WEB_CONCURRENCY`. The first process starts the workers, keeps their rate-limit counts, passes cache messages
between them and restarts any that stop. Background jobs run in one worker. Redis is not needed.

## Several servers

1. Put them behind a load balancer and set `TRUST_PROXY=true` (the API trusts one proxy hop).
2. Give all of them the same `REDIS_URL` and the real `API_REPLICAS`.
3. Set `DISABLE_SCHEDULER=true` on all but one. Scheduled announcements are not claimed before sending, so two
   schedulers can send one twice.
4. Health check: `GET /health`. It queries the database, so do not call it every second.

If Redis is unreachable each server counts its own requests and weighs each one by `API_REPLICAS`, so the limits stay in
force (a person may get less than the full limit until Redis is back). Without Redis, a change such as suspending a
school reaches the other servers only when their caches expire:

| Cached | For at most |
|---|---|
| Token check, profile (account status, role) | `AUTH_CACHE_TTL_SECONDS` |
| Ended sessions | 10 s |
| Settings, page access, IP lists | 30 s |
| School status and modules, role permissions | 60 s |

On the instance that makes a change through the API, and wherever the message arrives, it applies at once.
A change made directly in the database or the Supabase dashboard applies when the cache expires.

## What the sign-in cache changes

Every token is still confirmed by Supabase Auth, and the application's session check runs on every request. A session
ended **only** at Supabase (not through this API) can keep working for up to `AUTH_CACHE_TTL_SECONDS`.

## Load testing

Never against production. See [scripts/load/README.md](../scripts/load/README.md).

## Still limited by

- Supabase: its plan's database size, connections and Auth rate limits. One token check per active person per page
  load still reaches Supabase Auth.
- Pages that read a whole school (class lists, reports, dashboards) still load every enrolment each time.

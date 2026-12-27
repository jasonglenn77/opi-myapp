# Sandbox (practice copy of the app)

A copy of the OPI app, with a copy of the real data, where staff can try anything
(new projects, fake change orders, invoices, schedules, closeouts) without touching
the real app, and put it all back with one button.

- Address: `https://sandbox.onpointinstallers.com` (set in `.env.sandbox`).
- Every screen has an amber **SANDBOX** strip, and the browser tab starts with "SANDBOX".
- Staff sign in with the same email and password as the real app. When the password
  doesn't match the sandbox's copy, it asks the real app (`/api/auth/check-password`,
  yes or no only) and saves the one that worked. Roles, permissions and new logins are
  as of the last copy. Set them on each.

## What keeps it away from the real app

| | How |
|---|---|
| Database | Its own MySQL on its own server. It never has the real database's address or password. |
| QuickBooks | Off. `APP_MODE=sandbox` blocks every QuickBooks call and token refresh in code, and the copy's QuickBooks tokens are deleted on load. (A sandbox refreshing QuickBooks' token would break the real app's connection, so this is the important one.) |
| Google Drive | Off (blocked in code; no service-account key in its env). |
| Email | Never sent (blocked in code). |
| Documents | Copied documents open from the shared S3 bucket. New uploads go under `sandbox/`. Deleting a document never deletes the file. |
| Sign-ins | Its own `JWT_SECRET`: a sandbox sign-in doesn't work on the real app, and vice versa. |
| Messages | Its own. A message sent here isn't seen on the real app, or the other way round. A reset keeps them. |
| Nightly jobs | None. The QuickBooks/Drive cron runs only on the real server. |

Code: `backend/app/sandbox/` (`__init__.py` guard, `reset.py`, `fakeqbo.py`, `routes.py`),
`frontend/src/pages/sandbox.js`, `frontend/src/utils/sandbox.js`.

## Practice QuickBooks (menu → Data → Practice QuickBooks)

The app only reads QuickBooks, so the sandbox page makes the QuickBooks side of a test.
Each record is saved in QuickBooks' own format through the same code the real sync uses,
then the after-sync steps run (job totals, billing, work packages, Pipeline links, Setup's
change check). The whole flow can be practised:

1. **Pipeline**: create the RFQ / quote as usual.
2. **Practice QuickBooks → Quote estimate**: pick the Pipeline quote, enter costs and
   prices (or copy a real estimate), Pending or Accepted.
3. **Practice QuickBooks → QuickBooks project**: makes the project and puts the estimate
   on it. The quote shows as Won and the job appears in **Project Setup**.
4. **On a project**: add change-order estimates (Pending → Accepted sends the job back to
   Setup's To do), invoice part or all of an estimate, record the customer's payment, add
   vendor bills (the item sets the expense category; Contract Labor is crew pay), mark bills paid.
5. Everything else (Setup, schedules, crew offers, Closeout, Cash Flow) works as in the real app.

Made-up QuickBooks ids start at 990000001 (customers) and 1990000001 (transactions).

## Reset

**Practice QuickBooks → Reset the sandbox…** puts the data back the way it was copied,
for everyone. Only tables changed since the last reset are copied back (seconds to about
a minute; up to 2 minutes when MySQL restarted, or with "Copy every table").
Command line: `docker compose -f docker-compose.sandbox.yml exec backend python -m app.sandbox.reset reset [--full]`.

## Refresh it with today's real data

From the laptop (replaces everything in the sandbox, so warn staff):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\sandbox\refresh-from-prod.ps1 -Sandbox ubuntu@<sandbox-ip> -SandboxKey <sandbox.pem>
```

Prod side: the same read-only `mysqldump` as the local refresh. Sandbox side:
`scripts/sandbox/load-dump.sh` (import, unlink QuickBooks, migrate, save as the reset copy).

## Deploy new code to it

On the sandbox server: `bash ~/apps/myapp/scripts/sandbox/deploy.sh` (pull, rebuild, migrate
the live and the reset copy). Deploying to the sandbox first is also a good test before prod.

## One-time server setup

1. **Server** (in the same AWS account as the real app): Lightsail, Ubuntu 22.04+, 2 GB RAM
   ($12/month) is enough; 4 GB ($24) if it feels slow. Static IP. Firewall: 22, 80, 443.
2. **DNS**: A record `sandbox.onpointinstallers.com` → the static IP.
3. **Docker**: `curl -fsSL https://get.docker.com | sh && sudo usermod -aG docker ubuntu` (log out and in).
4. **Code**: `mkdir -p ~/apps && cd ~/apps && git clone <repo> myapp && cd myapp`.
5. **Env**: `cp .env.sandbox.example .env.sandbox`, fill in new MySQL passwords, a new
   `JWT_SECRET` (`openssl rand -hex 32`) and the S3 keys. Leave QuickBooks, Drive and SMTP empty.
6. **Start**: `docker compose -f docker-compose.sandbox.yml up -d --build`
   (Caddy gets the HTTPS certificate once DNS points at the server).
7. **Load data**: run `refresh-from-prod.ps1` from the laptop (above).
8. Open the address, check the amber strip, sign in, open Practice QuickBooks.

Run as a sandbox on dev: `APP_MODE=sandbox docker compose -f docker-compose.dev.yml up -d backend`
(then `python -m app.sandbox.reset snapshot` once, after granting the app's MySQL user
`myapp_pristine.*`). Restart without `APP_MODE` to go back.

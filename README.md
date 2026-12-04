# Accumax Support Desk

Ticketing system for tracking remote support given to clients. Every time an
engineer needs to remote into a client machine, they open (or pick) a ticket,
press **Start remote session**, do the work, and press **End session** with a
note of what was done. The result is a searchable record of who connected to
which client, when, for how long, with what tool, and what the outcome was.

## Features

- **Tickets** – client, issue, category, priority, status, assignee, who asked and how (`RS-00001` numbering)
- **Remote sessions** – live timer per session, tool / machine / remote ID / purpose, mandatory work summary and outcome on end; past sessions can be logged afterwards
- **SLA timers** – a first-response clock and a resolution clock on every ticket, with targets per priority (see below)
- **Attachments** – screenshots, logs and other files on a ticket: pick, drag in, or paste a screenshot (4 MB per file on Vercel, 20 MB locally)
- **Dashboard** – live sessions right now, SLA-overdue tickets, ticket counts, your open tickets, remote time this month
- **Session log** – filter by engineer, client and date; export to CSV (for reports or billing)
- **Clients** – contact details and notes per client
- **Activity timeline** – notes plus an automatic audit trail on every ticket
- **Admin** – engineer accounts (admin and engineer roles, password sign-in), SLA targets and the public-holiday calendar

Rules the app enforces: starting a session moves an open ticket to *In progress*
and assigns it to you if unassigned; a ticket cannot be resolved or closed while
a session is still live; only the engineer who started a session (or an admin)
can end it.

## SLA timers

Clocks count **office hours only: Mon–Fri, 09:00–18:00, excluding public
holidays**. Nights, weekends and holidays do not count, so a ticket opened Friday 17:50 with a 15-minute target is due
Monday 09:05. A working day is 9 hours.

| Priority | First response within | Resolved within |
| --- | --- | --- |
| Critical | 15 min | 4 h |
| High | 1 h | 9 h (1 working day) |
| Medium | 4 h | 18 h (2 working days) |
| Low | 9 h (1 working day) | 45 h (5 working days) |

These are starting values; an admin can change them under **Admin → SLA targets**.

- Both clocks start when the ticket is opened.
- The response clock stops at the first engineer action: a note, a remote session, or a status change.
- The resolution clock stops when the ticket is resolved or closed, and does not count office time spent in *Pending client*.
- Chips turn amber when less than 20% of the target is left and red when overdue. The ticket list can be filtered to *SLA overdue*.
- Office hours and their time zone (Malaysia time, UTC+8) are set in `src/bizhours.js` (`CONFIG`).

### Public holidays

Malaysia's **national** holidays for 2026 and 2027 are preloaded on first run
(2027 from the Cabinet's published list; Hari Raya Puasa, Hari Raya Qurban and
Deepavali are marked "subject to change" there). When a national holiday falls
on a Sunday, the next working day is preloaded as a replacement holiday.

An admin maintains the calendar under **Admin → Public holidays**:

- add your **state** holidays (for example Thaipusam, Nuzul Al-Quran, the state ruler's birthday) — these are not preloaded because they differ by state
- add each new year's list when it is announced, and correct any date that moves
- remove a preloaded day your office works on

Changing the calendar immediately re-times every open ticket.

## Deploy on Vercel

The app runs on Vercel as an Express function with a hosted Postgres database.
Vercel has no permanent disk, so everything (tickets, sessions, attachments) is
stored in Postgres.

1. **Database** – in the Vercel project open **Storage → Create Database → Neon (Postgres)**, choose the **Singapore** region, and connect it to the project. This adds the `DATABASE_URL` environment variable (leave **Custom Prefix** empty; if you do set one, the app still finds the connection string). Make sure it is enabled for the **Production** environment.
2. **Admin password** – in **Settings → Environment Variables** add `ADMIN_PASSWORD` (10+ characters). It is used once, to create the `admin` account on the first request.
3. **Redeploy** – so the new variables take effect. Tables are created automatically on first use.
4. Open the site, sign in as `admin`, change the password under **Password**, then add engineers under **Admin**.

Until steps 1–2 are done the site shows an "Almost there" page saying what is missing.

Things to know about the hosted setup:

- **It is on the public internet.** Anyone with the link reaches the sign-in page. Use strong passwords, give each engineer their own account, and disable accounts when people leave. Failed sign-ins are limited to 8 per 15 minutes per address and username. For an extra layer, turn on **Vercel → Settings → Deployment Protection**.
- **Attachments are limited to 4 MB each** (Vercel caps a request at 4.5 MB) and count against the database's storage quota.
- `vercel.json` runs the function in Singapore (`sin1`), next to the database, and sets the security headers for the static pages.
- SLA office hours are fixed to Malaysia time (UTC+8) in `src/bizhours.js`, independent of the server's clock.

## Run it on your own PC

Requires Node.js 20 or newer. Without `DATABASE_URL` the app uses a built-in
Postgres engine and keeps its data in the `data/` folder, so there is nothing
else to install.

```bash
npm install
npm start
```

Open http://localhost:3000. Other PCs on the office network use the
`http://<this-pc-ip>:3000` address printed at start-up. On first run an `admin`
account is created and its generated password is printed once in the terminal.
Back up by copying the `data/` folder while the app is stopped. Locally,
attachments can be up to 20 MB.

To develop against the hosted database instead, set `DATABASE_URL` before `npm start`.

### Configuration (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | – | Postgres connection string. Set by Vercel's Neon integration. Unset = built-in local database |
| `ADMIN_PASSWORD` | generated locally, **required on Vercel** | Password for the first admin account (first run only) |
| `ADMIN_USERNAME` | `admin` | Username for the first admin account |
| `MAX_UPLOAD_MB` | 4 on Vercel, 20 locally | Attachment size limit |
| `PORT` | `3000` | HTTP port (local) |
| `DATA_DIR` | `data/pgdata` | Folder for the built-in local database |
| `TRUST_PROXY` | – | Set to `1` when self-hosting behind a reverse proxy |

> Do not store remote-access passwords in tickets, sessions or client notes.
> The "Remote ID / address" field is for IDs and hostnames only.

## Development

```bash
npm run dev
```

```bash
npm test
```

Tests run against an in-memory Postgres. To run them against a real server, point
`TEST_DATABASE_URL` at an **empty, throwaway** database.

- `server.js` – entry point (exports the app for Vercel; listens when run directly)
- `src/db.js` – schema and database access · `src/auth.js` – passwords, login sessions, login limiter
- `src/sla.js` – SLA clocks · `src/bizhours.js` – office-hours maths, shared with the browser · `src/holidays.js` – preloaded holiday list
- `src/api.js` – REST API
- `public/` – single-page UI (plain HTML/CSS/JS, no build step)
- `vercel.json` – region and static-file headers
- `test/` – API tests

## Desktop app (Windows installer)

Engineers can use the support desk as an installed Windows program instead of a browser tab.
It opens the same hosted site, so the data is shared. See [desktop/README.md](desktop/README.md).

## Run it in-house (Proxmox container)

The app and its database can run on your own server instead of Vercel, reachable only on
the office network. One script sets everything up. See [deploy/README.md](deploy/README.md).

## License keys

The system runs a 30-day trial, then needs a license key (company, end date, user limit)
entered under Admin. See [LICENSING.md](LICENSING.md).

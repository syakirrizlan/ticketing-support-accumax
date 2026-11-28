# Remote Support Desk

Ticketing system for tracking remote support given to clients. Every time an
engineer needs to remote into a client machine, they open (or pick) a ticket,
press **Start remote session**, do the work, and press **End session** with a
note of what was done. The result is a searchable record of who connected to
which client, when, for how long, with what tool, and what the outcome was.

## Features

- **Tickets** – client, issue, category, priority, status, assignee, who asked and how (`RS-00001` numbering)
- **Remote sessions** – live timer per session, tool / machine / remote ID / purpose, mandatory work summary and outcome on end; past sessions can be logged afterwards
- **SLA timers** – a first-response clock and a resolution clock on every ticket, with targets per priority (see below)
- **Attachments** – screenshots, logs and other files on a ticket: pick, drag in, or paste a screenshot (20 MB per file)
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
- Office hours are set in `public/bizhours.js` (`CONFIG`) and use the time zone of the PC running the app, so set that PC's clock and time zone correctly.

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

## Run it

Requires Node.js 22.13 or newer. The database is a single SQLite file, so there is nothing else to install.

```bash
npm install
npm start
```

Open http://localhost:3000. Other PCs on the office network use the
`http://<this-pc-ip>:3000` address printed at start-up (allow the port through
the PC's firewall if they cannot connect). On first run an `admin` account is created and its
generated password is printed once in the terminal — sign in, change it via
**Password**, then add your engineers under **Users**.

### Configuration (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `DB_FILE` | `data/support.db` | SQLite database file |
| `UPLOAD_DIR` | `uploads/` next to the database | Where attachment files are stored |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / generated | First admin account (first run only) |
| `NODE_ENV=production` | – | Marks the login cookie `Secure` (use behind HTTPS) |
| `TRUST_PROXY` | – | Set to `1` when behind a reverse proxy |

**Backup:** copy the whole `data/` folder (database plus attachments).

The app is meant for the office network and is for engineers only; there is no
client login. Do not expose it to the internet as-is — that would need an HTTPS
reverse proxy and `NODE_ENV=production`.

> Do not store remote-access passwords in tickets, sessions or client notes.
> The "Remote ID / address" field is for IDs and hostnames only.

## Development

```bash
npm run dev
```

```bash
npm test
```

- `server.js` – entry point
- `src/db.js` – schema · `src/auth.js` – passwords and login sessions · `src/holidays.js` – preloaded holiday list · `src/sla.js` – SLA clocks (office-hours maths in `public/bizhours.js`, shared with the browser) · `src/app.js` – REST API
- `public/` – single-page UI (plain HTML/CSS/JS, no build step)
- `test/` – API tests (in-memory database)

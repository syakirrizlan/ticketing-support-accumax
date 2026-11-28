# Remote Support Desk

Ticketing system for tracking remote support given to clients. Every time an
engineer needs to remote into a client machine, they open (or pick) a ticket,
press **Start remote session**, do the work, and press **End session** with a
note of what was done. The result is a searchable record of who connected to
which client, when, for how long, with what tool, and what the outcome was.

## Features

- **Tickets** – client, issue, category, priority, status, assignee, who asked and how (`RS-00001` numbering)
- **Remote sessions** – live timer per session, tool / machine / remote ID / purpose, mandatory work summary and outcome on end; past sessions can be logged afterwards
- **Dashboard** – live sessions right now, ticket counts, your open tickets, remote time this month
- **Session log** – filter by engineer, client and date; export to CSV (for reports or billing)
- **Clients** – contact details and notes per client
- **Activity timeline** – notes plus an automatic audit trail on every ticket
- **Users** – admin and engineer roles, password sign-in

Rules the app enforces: starting a session moves an open ticket to *In progress*
and assigns it to you if unassigned; a ticket cannot be resolved or closed while
a session is still live; only the engineer who started a session (or an admin)
can end it.

## Run it

Requires Node.js 22.13 or newer. The database is a single SQLite file, so there is nothing else to install.

```bash
npm install
npm start
```

Open http://localhost:3000. On first run an `admin` account is created and its
generated password is printed once in the terminal — sign in, change it via
**Password**, then add your engineers under **Users**.

### Configuration (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `DB_FILE` | `data/support.db` | SQLite database file — back this file up |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / generated | First admin account (first run only) |
| `NODE_ENV=production` | – | Marks the login cookie `Secure` (use behind HTTPS) |
| `TRUST_PROXY` | – | Set to `1` when behind a reverse proxy |

For anything beyond a trusted office network, put it behind an HTTPS reverse
proxy and set `NODE_ENV=production`.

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
- `src/db.js` – schema · `src/auth.js` – passwords and login sessions · `src/app.js` – REST API
- `public/` – single-page UI (plain HTML/CSS/JS, no build step)
- `test/` – API tests (in-memory database)

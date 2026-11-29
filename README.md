# Moonshot Project

A dispatch and responder app for fire service and EMS. Dispatch receives a call (patient info, address, priority), the system recommends the closest available unit that fits the call type, and the responder updates status from a phone or tablet.

**Status: working prototype.** Built from the final wireframes. Do not use with real patient data until it has been through the agency's security, legal and HIPAA review (see [SECURITY.md](SECURITY.md)).

## Quick start

Requires Node.js 22.13 or newer (developed on Node 24). There's no database server to install: it uses Node's built-in SQLite.

```bash
npm install
npm run setup     # creates server/.env with fresh random encryption keys
npm run seed      # demo stations, units, hospitals, users (prints passwords once)
npm run dev       # API on :4000 and the web app on http://127.0.0.1:5173
```

To pick your own demo password instead of random ones: `SEED_PASSWORD='Your-Pass-123!' npm run seed`. To wipe and reseed: `npm run seed -- --reset` (stop the server first).

Demo accounts: `calltaker`, `dispatcher`, `supervisor`, and responders `medic1a`, `medic1b`, `engine2a`. Responders choose a unit at sign-in. Try it with two browsers (or one normal window and one private window): sign in as a responder on Medic 1 in one and as the dispatcher in the other, create a call, and assign it.

### Testing on your phone

```bash
npm run dev:phone
```

Stop `npm run dev` first (both use port 5173). This serves the app over HTTPS on your local network, which phone browsers require for the microphone (in-app calls) and GPS. With your phone on the same Wi-Fi, open the `https://<your-computer-ip>:5173` address it prints. Accept the self-signed certificate warning once, and allow Node.js through Windows Firewall on Private networks if the page doesn't load. The API stays bound to your computer, and the phone reaches it through the dev server's proxy. Anyone on the same Wi-Fi can reach the sign-in page while it runs, so use demo data only.

Other commands:

| Command | What it does |
|---|---|
| `npm test` | Server tests: auth, CSRF, role checks, responder isolation, encryption at rest, audit chain |
| `npm run typecheck` | TypeScript checks for server and client |
| `npm run build` then `npm start` | Production build; the server also serves the web app |
| `npm run add-user -w server -- jdoe "Jane Doe" dispatcher,call_taker` | Create an account (prints a temporary password) |

## Screens (from `wireframes/Final Wireframe Dispatch Console.pdf`)

| Wireframe | Route | Notes |
|---|---|---|
| Dispatcher console | `/console` | Call queue, intake form with autosave, "Incident already reported" check, suggested priority, fire details for fire calls, recommended units, status board (closest first), contact-unit panel, map |
| Responder alert | `/responder` (while dispatched) | Acknowledge and En route are separate buttons; Navigate opens the device's maps app |
| Responder active | `/responder` (after En route) | Status steps, hospital choice for transport, notes, Request backup, Emergency |
| Incident detail | `/incidents/:id` | Timeline, notes, units (call crew / reassign / release / add), premise history, hospital destination and diversion, mutual aid, audit log (supervisors) |
| Supervisor dashboard | `/supervisor` | Tiles, alerts, response time vs target, call volume EMS vs fire, utilization, system status, CSV exports, audit search and integrity check |
| Sign-in | `/sign-in` | Role choice, responder unit, crew and personal phone, two-step code, permissions table |
| (added) Settings | `/settings` | Alert thresholds and data retention (supervisor) |
| (added) Account | `/account` | Turn on two-step sign-in, change password |

## Layout

```
server/            Express API (TypeScript, runs directly on Node with no build step)
  src/app.ts         security headers, routing, background jobs
  src/auth.ts        sessions, sign-in, two-step sign-in, CSRF, shifts
  src/rbac.ts        role permissions (the table from the sign-in wireframe)
  src/crypto.ts      field encryption, blind index, password hashing, TOTP
  src/audit.ts       append-only, hash-chained audit log
  src/services.ts    assignment, status changes, recommendations, alerts, retention
  src/routes/        incidents, units, responder, console, supervisor
  test/              node:test suites
client/            React + Vite web app (console, responder, supervisor)
docs/              planning conversation export
wireframes/        PDF wireframes
```

## Placeholders to replace for real use

- **Geocoding and map**: `server/src/geo.ts` turns addresses into stable fake coordinates near `MAP_CENTER_LAT/LNG`, and ETA is straight-line distance × road factor. Swap in the agency's geocoder and routing service, and its GIS for the map.
- **Codes**: nature-of-call codes and priorities in `server/src/reference.ts` are placeholders for the agency's EMD/EFD protocols.
- **Contacting dispatch / units**: three ways, from the responder footer and the dispatcher's Contact panel:
  1. **In-app voice call** (WebRTC). Works on any device with a microphone, including Wi-Fi tablets and desktops. A responder's call rings every dispatcher with the console open, and the first to answer takes it. Dispatchers can also call a unit. Needs HTTPS on anything other than `localhost`. Across different networks, set `ICE_SERVERS` in `server/.env` to the agency's STUN/TURN server, e.g. `ICE_SERVERS=[{"urls":"turn:turn.example.org:3478","username":"u","credential":"p"}]`.
  2. **Phone**: the dispatch number (`DISPATCH_PHONE`) is shown on screen as a `tel:` link, so it can also be dialed by hand from any phone. Taps are logged.
  3. **Radio**: the unit's channel is shown, with a "Log radio hail" button. Radio traffic itself isn't sent through the app.

  There's no 911 (ANI/ALI) or CAD integration.
- **Mutual aid**: requests are recorded and their status updated by hand.
- **Backup/failover**: single server. See SECURITY.md.

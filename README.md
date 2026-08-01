# Odoo WhatsApp Sidecar for CapRover

An MIT-licensed, standalone Baileys gateway for Odoo WhatsApp connectors. It
is designed to run as a persistent CapRover app while Odoo/Odoo.sh connects to
it over HTTPS.

This repository is independent of any Odoo addon. It does not contain or
redistribute proprietary Odoo connector code.

## Features

- API-key-protected HTTP API for multiple Odoo databases/accounts
- Persistent Baileys sessions, automatically restored after redeploy/restart
- Soft disconnect keeps credentials; logout wipes them (matches Odoo Connect flow)
- LID → phone resolution so replies go to real numbers (not fake `+698…` Sent To)
- QR pairing, connection status, logout, text messages, and media messages
- WhatsApp blocklist fetch / block / unblock (used by Odoo "Sync from WhatsApp")
- JSON-RPC callbacks to Odoo for connection changes and inbound text messages
- Container health endpoint at `GET /health`
- Compatible empty history-import endpoints, so Odoo's post-pairing import
  wizard completes without requesting an unsupported full history sync

## Deploy with CapRover

1. Publish this repository to GitHub.
2. In CapRover, create an app such as `odoo-whatsapp-sidecar`.
3. Set the app's **HTTP Container Port** to `3100`.
4. Attach a domain and enable HTTPS.
5. In **App Configs → Environmental Variables**, set:

   ```env
   API_KEY=<generate with: openssl rand -hex 32>
   SESSIONS_DIR=/data/sessions
   LOG_LEVEL=info
   # Optional: fail sends before Odoo's 30s HTTP timeout (default 20000)
   # SEND_TIMEOUT_MS=20000
   ```

6. In **App Configs → Persistent Directories**, add a persistent volume:

   | Label | Path in App |
   | --- | --- |
   | `whatsapp-sessions` | `/data/sessions` |

   Session credentials are lost after a redeploy if this mount is omitted.
7. Deploy from the public GitHub repository. CapRover reads
   [`captain-definition`](captain-definition) and builds the included
   [`Dockerfile`](Dockerfile).
8. Verify the app:

   ```bash
   curl https://sidecar.example.com/health
   ```

   A healthy response contains `{"status":"ok","sessions":{}}`.

## Configure Odoo

In **Settings → Open WhatsApp Connector**:

1. Set **Default Sidecar URL** to `https://sidecar.example.com`.
2. Set **Default API Key** to the same value configured as `API_KEY` in
   CapRover.
3. On each QR WhatsApp account, confirm the Sidecar URL/API key and select
   **Connect**.
4. Scan the displayed QR code in WhatsApp.

The sidecar sends callbacks to the account’s public Odoo callback URL. On
Odoo.sh, ensure `web.base.url` is the public HTTPS URL. The sidecar must be
able to reach that URL.

Account ids are namespaced by Odoo database name, such as `production_12`, so
one sidecar can serve multiple Odoo instances. Use a comma-separated `API_KEY`
allow-list when separate Odoo instances require distinct keys.

## API summary

All routes except `/health` require:

```http
X-Api-Key: <API_KEY>
```

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness and session summary |
| `POST` | `/session/create` | Create/restore a session and request QR pairing |
| `GET` | `/session/:id/status` | Connection state |
| `GET` | `/session/:id/qr` | Current QR data URL |
| `POST` | `/session/:id/logout` | Logout and remove credentials |
| `GET` | `/session/:id/blocklist` | Fetch WhatsApp blocklist JIDs |
| `POST` | `/session/:id/contacts/:jid/block` | Block a contact |
| `POST` | `/session/:id/contacts/:jid/unblock` | Unblock a contact |
| `POST` | `/send/text` | Send a text message |
| `POST` | `/send/media` | Send base64 media |

## Security

- Always configure `API_KEY`; the service intentionally returns `503` for
  authenticated routes when it is missing.
- Expose the app only through CapRover HTTPS. Do not publish port `3100`
  directly.
- The `/data/sessions` volume contains WhatsApp credentials. Restrict backup
  and server access to trusted administrators.
- Rotate the API key by deploying the new key in CapRover, then updating the
  Odoo configuration.

## Backup and recovery

Back up the `whatsapp-sessions` persistent volume before server migration or
major upgrades. Restoring it preserves linked-device credentials. If the
volume is lost, connect the account and scan a new QR code.

## Local development

```bash
cp .env.example .env
npm ci
npm run typecheck
npm test
npm run build
npm start
```

## Scope

This first release intentionally implements the portable core session and
messaging API. It does not claim compatibility with proprietary or
connector-specific advanced workflows such as communities, newsletters, calls,
status stories, presence, or full history import. The history API deliberately
returns an empty completed import rather than returning a 404 to Odoo.

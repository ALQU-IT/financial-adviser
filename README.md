# Financial Adviser

A self-hosted spending dashboard. Upload your monthly credit card statement
(CSV), see where your money goes — by category, merchant and month — and spot
where you can save.

See [docs/CONCEPT.md](docs/CONCEPT.md) for the full concept and roadmap.

## Features (Phase 1)

- 🔐 **User login** — session-based auth; the first visit creates the admin
  account, the admin adds further users. Each user sees only their own data.
- 📄 **CSV import wizard** — auto-detects the date/description/amount columns,
  date format (`31.01.2026`, `2026-01-31`, …), number format (`1.234,56` and
  `1,234.56`) and sign convention; column settings are saved per provider.
- 🏷️ **Automatic categorization** — keyword rules (German + international
  merchants included). Re-categorizing a transaction creates a personal rule
  that also applies to future imports.
- 📊 **Dashboard** — monthly spend with month-over-month change, spending by
  category, 6-month trend, top merchants, uncategorized-review counter.
- 🗑️ **Safe imports** — delete a statement to remove all of its transactions
  if an import went wrong.

All data lives in a single SQLite database — no cloud, no third-party services.

## Development

```bash
npm install
npm run dev
```

Open http://localhost:3000 — the first visit takes you to `/setup` to create
the admin account. Data is stored in `./data/finance.db` (override with the
`DATA_DIR` env var).

## Deployment on TrueNAS SCALE

1. Build/publish the image (the included GitHub Action publishes
   `ghcr.io/<owner>/financial-adviser:latest` on every push to `main`), or
   build locally: `docker build -t financial-adviser .`
   The app runs as UID/GID **568:568** (the TrueNAS `apps` user). The
   container fixes the data directory's ownership itself on start, so a
   dataset created by TrueNAS or Docker works as is; set `PUID`/`PGID` if you
   need a different user. Only a read-only mount (or NFS with `root_squash`)
   still needs a manual `chown -R 568:568 /mnt/<pool>/<dataset>` — the
   container log says so explicitly if that happens.
2. In TrueNAS: **Apps → Discover Apps → ⋮ → Install via YAML** and paste
   [docker-compose.yaml](docker-compose.yaml) (adjust the host path and port),
   or configure the same values manually via **Custom App**:
   - **Image:** `ghcr.io/<owner>/financial-adviser:latest`
   - **Port:** map container port `3000` to a free host port
   - **Storage:** mount a dataset (host path) at `/data` — this holds the
     SQLite database; snapshot/replicate it for backups
3. Open `http://<nas-ip>:<port>`, create the admin account, done.

### HTTPS (self-signed)

The compose file includes a Caddy sidecar that serves the app at
`https://<nas-ip>:3443` with a self-signed certificate from its own local CA
(auto-generated, auto-renewed, persisted in the `caddy_data` volume).
Plain `http://` — on port `3443` itself or on the old port `3001` — redirects
to HTTPS, the app publishes no plain-HTTP port itself,
and the session cookie is marked `Secure` (`COOKIE_SECURE=true`).

**Trusting the certificate** — optional for normal use, but **required for
security keys / passkeys**: Chrome, Brave and Edge refuse them on any page
showing “Not secure”. Export Caddy's root certificate once and install it on
each device:

1. On the NAS (TrueNAS: System → Shell), copy it out of the Caddy container:

   ```bash
   sudo docker cp financial-adviser-tls:/data/caddy/pki/authorities/local/root.crt /mnt/tank/apps/caddy-root.crt
   ```

   (any dataset path you can reach from your PC, e.g. an SMB share). The
   certificate persists across updates, so this is a one-time step.
2. Install it on each device:
   - **Windows** (Chrome, Brave, Edge): double-click `caddy-root.crt` →
     *Install Certificate…* → *Current User* → *Place all certificates in the
     following store* → *Browse…* → **Trusted Root Certification
     Authorities** → Finish, and confirm the security warning.
   - **macOS**: open it in Keychain Access → *System* keychain → double-click
     the certificate → *Trust* → *Always Trust*.
   - **iPhone/iPad**: AirDrop or mail it to yourself → install the profile
     (Settings → *Profile Downloaded*) → then Settings → General → About →
     **Certificate Trust Settings** → enable it.
   - **Android**: Settings → Security → *Install a certificate* → *CA
     certificate*.
   - **Firefox** keeps its own list: Settings → Privacy & Security →
     Certificates → *View Certificates* → Authorities → Import.
3. **Fully restart the browser** (all windows) and open the app by its
   hostname. The address bar no longer says “Not secure”.

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `DATA_DIR` | `/data` (Docker) / `./data` (dev) | Where the SQLite db is stored |
| `COOKIE_SECURE` | unset | Set to `true` when serving via HTTPS |
| `CURRENCY` | `EUR` | Display currency (ISO 4217 code, e.g. `CHF`) |
| `PUID` / `PGID` | `568` | User the server runs as; the data directory is chowned to it |
| `RESET_2FA_USER` | unset | Clears that user's two-factor authentication on start (lockout recovery) — remove it again afterwards |
| `WEBAUTHN_RP_ID` / `APP_ORIGIN` | from the request | Override the hostname/origin security keys are bound to (rarely needed) |

### Two-factor authentication (optional)

Each user can turn it on under **account menu → Security & 2FA**; nobody is
forced to. Once on, signing in needs the password plus one of:

- **Authenticator app** (TOTP): Google/Microsoft Authenticator, 1Password,
  Bitwarden, Aegis, … — scan the QR code, confirm one code.
- **Security key or passkey** (FIDO2/WebAuthn): YubiKey, Windows Hello,
  Touch ID/Face ID, Android.
- **Recovery code**: 10 one-time codes are shown when you turn on your first
  method. Save them.

Adding or turning off a method, removing a key or regenerating recovery
codes asks for the password again. Admins can **Reset 2FA** for another user on the Users
page.

**Security keys need a hostname and a trusted certificate.** Browsers refuse
WebAuthn on an IP address (`https://192.168.1.10:3443` won't work) and on
certificate warnings. So:

1. Reach the NAS by name — e.g. `https://truenas.local:3443` (mDNS works on
   most networks), or add a DNS entry in your router/Pi-hole such as
   `money.home.arpa` → NAS IP.
2. Trust Caddy's root certificate on each device (see above).
3. Register the key **while using that hostname**: a key is bound to the
   name it was registered on, and only works there.

The authenticator app works with any address, including the IP.

**Locked out** (lost phone/key *and* recovery codes)? Another admin can reset
it on the Users page. If you are the only admin, add
`RESET_2FA_USER: <your username>` to the app's environment, restart, sign in
with your password, then remove the variable and restart again.

> **Note:** keep the app LAN-only and use your VPN (WireGuard/Tailscale) for
> remote access. Don't port-forward it to the internet without an extra auth
> layer in front.

### Security

- **Headers:** every response carries a Content-Security-Policy (own scripts
  and styles only, `frame-ancestors 'none'`), `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, a
  Permissions-Policy that allows only WebAuthn, and same-origin COOP/CORP.
  `X-Powered-By` is off. HSTS is deliberately not sent: browsers apply it to
  the whole hostname, which would force HTTPS on other apps on the same NAS.
- **Sign-in limits:** 10 wrong passwords from one address, 30 for one
  username (from anywhere), or 10 wrong 2FA codes for one account block
  further attempts for 15 minutes. Password checks run at most two at a time.
- **Sessions:** adding an authenticator app or security key signs you out on
  all other devices.
- **Data at rest:** the database folder is `700` and its files `600`, and
  session tokens are stored only as hashes. Keep snapshots and replicas of
  the dataset as private as the live data: they still contain password
  hashes and 2FA secrets.
- **Imports:** at most 2000 remembered category rules per user, and very
  large imports against many rules are refused (split the file).
- Caddy issues certificates on demand for whatever name or IP you reach it
  by (`tls internal { on_demand }`). That is fine on a LAN; if port 3443 is
  ever reachable from untrusted networks, replace it with your explicit
  hostnames.

## License

GPL-3.0 — see [LICENSE](LICENSE).

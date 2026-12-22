# Voxpane.Auth

Optional WebAuthn login service for a single user's OpenCode instance. Run one
process per devbox. Enrollment, the browser/native client and provisioning are
separate from this API. Existing desktop pairing continues to work independently.

## Build and test

Use the .NET 11 SDK, access to the Farsight NuGet feed and Node 26. From the
repository root:

```sh
dotnet build auth
node --test tests/auth.test.mjs
docker build -t voxpane-auth auth
```

The test generates an ephemeral ES256 credential and starts an isolated fake
OpenCode server. It does not use a physical key or the local OpenCode service.

With `@playwright/test` and Chromium installed, run
`TEST_ENROLLMENT=1 node --test tests/auth.test.mjs` as a second test. It uses
a virtual USB authenticator, loads the static page and passes its output to
the real verification service with an isolated fake OpenCode server.

## One-time YubiKey enrollment

Mount [enroll.html](enroll.html) read-only at `/srv/voxpane/enroll.html` in
Caddy. Serve it on the exact HTTPS origin configured as `WebAuthn__Origin`.
Example handler inside that site, before the catch-all OpenCode handler:

```caddyfile
handle /voxpane/enroll {
    header {
        Cache-Control "no-store"
        Content-Security-Policy "frame-ancestors 'none'"
        X-Content-Type-Options "nosniff"
    }
    root * /srv/voxpane
    rewrite * /enroll.html
    file_server
}
```

The page can run before Voxpane.Auth is configured. Open `/voxpane/enroll`
on a trusted device, check the domain and click **Register YubiKey**. Select
the physical security key and follow the PIN and touch prompts. This creates
a discoverable ES256 credential for the current hostname. Each registration
uses a new slot. Selecting a YubiKey is a manual trust decision; there is no
manufacturer attestation check.

The page has no external assets, storage or registration API. Copy the three
YAML lines before closing the tab. Verify the source of the values before
deploying them for the intended user. Map `webauthn_credential_id`,
`webauthn_public_key` and `webauthn_user_handle` to `WebAuthn__CredentialId`,
`WebAuthn__PublicKey` and `WebAuthn__UserHandle` respectively. Only deploying
the configuration and starting or restarting the service grants access.

## Configuration

Provide environment variables at deployment time:

| Variable | Value |
| --- | --- |
| `WebAuthn__Origin` | Exact trusted HTTPS origin, e.g. `https://login.example.org` (no trailing slash). Its hostname is the RP ID. |
| `WebAuthn__CredentialId` | Registered credential ID, base64url. |
| `WebAuthn__PublicKey` | Registered COSE public key, base64url. |
| `WebAuthn__UserHandle` | Registration user ID, base64url. |
| `OpenCode__RegistrationPath` | Local service registration file, default `/run/opencode/service.json`. |
| `Instrumentation__MetricsListenUrl` | Optional private Prometheus listener, e.g. `http://127.0.0.1:9090` (`/metrics`). |
| `Instrumentation__LogsOTLPUrl` | Optional OTLP log collector. |

Before enrollment, set the origin and omit all three credential fields. Health
and metrics stay available; both login routes return 404. Partial credentials
fail startup. Set all three fields together and restart to enable login.

Provision one credential from a trusted registration for this RP. To require a
hardware YubiKey, verify that policy at enrollment. Protect configuration against
changes. Keep an independent recovery path. Replacing the credential and restarting
blocks new logins with the old key; revoke existing sessions separately in OpenCode.

The service needs loopback access to OpenCode. A sidecar must share the devbox
network namespace and have read-only access to the current registration file,
including after rotation. The file contains a privileged password. Grant the
runtime UID narrowly scoped read access; never mount the entire home directory.
The service rereads the file after successful verification and only contacts
loopback, without redirects or proxies.

Expose only the two POST routes below through HTTPS. Serve the WebAuthn client
from the configured trusted origin. Keep `GET /api/health` (process liveness)
and metrics internal. Disable request and response body logging. A shared
limit of 60 requests per minute protects the single instance; apply per-client
limits at the proxy. No database or persistent counter store is used.

## Protocol

1. `POST /voxpane/auth/challenge` returns WebAuthn request options as JSON.
   The challenge expires after 60 seconds and is consumed atomically before
   signature verification. Restarting clears outstanding challenges.
2. Obtain an assertion with user verification. POST the public key credential
   JSON directly to `/voxpane/auth/verify`. The service checks the registered
   credential, origin, RP, challenge, user presence, verification and signature.
   It does not track authenticator signature counter changes between logins.
3. After verification the service calls `POST /api/pair` and redeems the code
   over loopback with `GET /auth/connect/{code}` and `Accept: application/json`.
   Only the first call uses the server password. Keep these URLs out of logs.
   `/verify` returns `{ "token": "..." }` with `Cache-Control: no-store`.
   Use the token as the OpenCode session password; no further exchange is needed.
   OpenCode controls session lifetime. Start again with a fresh challenge after
   a rejected assertion or an upstream failure (502).

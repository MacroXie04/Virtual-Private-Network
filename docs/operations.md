# Operations

See [deployment](deployment.md) for initial setup, Named Tunnel configuration, and the firewall boundary.

## Administration and subscriptions

For public deployments, open `https://ADMIN_PUBLIC_HOSTNAME`: `/` is the public home page; `/login` provides administrator login; `/overview`, `/exit-nodes`, and `/users` provide the overview, exit-node, and user pages; and `/s/…` serves subscriptions on the same origin. Cloudflare Access is not a replacement for the application administrator secret. Keep interactive Access and browser challenges off the subscription paths. Direct HTTP access is available only through the explicit [local configuration](deployment.md#local-access-without-cloudflare).

If `/var/lib/vpn-gateway/admin-secret` exists after first initialization, retrieve it once, store it in a password manager, confirm login, and remove the handoff file. Each user has an independent VLESS UUID and subscription token. Supported endpoints remain:

- `/s/TOKEN`
- `/s/TOKEN/links`
- `/s/TOKEN/sing-box`
- `/s/TOKEN/clash`

Each user row on the **Users** page offers **Rename user**; display names must stay unique among non-revoked users and only affect subscriptions and links, so renaming does not restart the gateway. The row also shows lifetime **Usage**: bytes uploaded and downloaded through the gateway by that user across every exit, sampled from sing-box's loopback stats API every 30 seconds, before each data-plane restart and at shutdown, and persisted in `usage.json` beside the revisions. Traffic in the final interval before an unclean stop is not counted. If `usage.json` cannot be loaded at startup (for example after a restore changed its mode from `0600` or its ownership), the controller keeps it as `usage.json.rejected-<timestamp>` and starts new totals; fix the file and move it back while the gateway is stopped to restore the history.

Import a subscription URL to receive all published exits. Plain and Base64 subscriptions contain one VLESS profile per exit; sing-box subscriptions include a selector and Clash subscriptions include a `select` group. The administrator's single-link export continues to use the default exit. A user's subscription token stays the same when exits change, while each exit profile has its own connection UUID.

New public subscription URLs use `https://ADMIN_PUBLIC_HOSTNAME`. Existing URLs on a separate subscription hostname continue to work while its original Tunnel route is retained. The internal worker accepts both the canonical administration hostname and the stored subscription hostname; the administration service forwards `/s/…` with the canonical administration Host. It does not read projection files or gain the worker's filesystem permissions. VPN connection links continue to use the separate `VPN_PUBLIC_HOSTNAME` over WSS.

## User accounts

Each user can sign in to their own portal at `https://ADMIN_PUBLIC_HOSTNAME/account/login` with their display name and a portal password. Creating a user generates that password and shows it once in the credentials card together with the raw subscription token, the VLESS link, the subscription URL and the portal address; hand all of it to the user. **Reset portal password** on a user row issues a new password, shown once again, and signs the user out of every portal session; it works for active and disabled users. Users created before this feature show **No portal password** until you reset one. Renaming a user changes their sign-in name.

The site root `https://ADMIN_PUBLIC_HOSTNAME/` is a constant home page that explains how to connect and links to the user sign-in and to the administration; it reads no cookie, never contacts the controller and reveals nothing about the gateway. Anonymous visitors reach it only with the public-home-page Access layout in the [deployment guide](deployment.md#configure-the-named-tunnel); under a hostname-wide administrator application they see the Access prompt, so hand out `/account/login` there. A signed-in administrator who opens `/` sees the same home page; its **Administration** link is a same-site navigation, so it sends the session cookie and opens the dashboard at `/overview` without a second sign-in.

Signed in, a user sees their VLESS link per published exit, downloads of the sing-box, Clash and plain link files, their lifetime usage, a **Generate new subscription link** action and a **Change password** form. The gateway stores only a fingerprint of subscription tokens, so an existing subscription URL can never be shown again; generating a new link invalidates the previous one immediately and shows the new URL once. Changing the password signs out the user's other devices. UUID rotation stays an administrator action because it restarts the gateway. Disabling or revoking a user ends their portal sessions at once, and only active users with a password can sign in; every sign-in failure shows the same message.

Portal changes are revisions like renames: they never restart sing-box but briefly enter maintenance while the candidate is checked and probed. Each user may make six such changes per ten minutes across all of their sessions, a user may hold at most eight portal sessions, and sessions expire after 60 minutes idle or 24 hours. Sign-in is limited per display name (10 attempts per 10 minutes) and per source address (120 per 5 minutes); behind the Tunnel every client shares one source address, so that second budget is portal-wide and any anonymous client can exhaust it. Use a Cloudflare rate-limiting rule on `/account/login` as the per-client control, as the deployment guide recommends. If a reset or a link generation loses its response, run it again; the previous secret is already superseded. Superseded password records remain in retained revisions under the root-only state directory, the same exposure as the administrator record.

## Let users choose an exit

On the **Exit nodes** page, the **Default exit node** control changes the exit used by existing single links and the default subscription entry. Under **Client-selectable exits**, an administrator can publish up to 15 additional approved Tailscale Exit Nodes or remove a published exit. Every active user can choose any published exit in their client. Users can choose different exits simultaneously, without an administration account or a gateway restart when they switch. This does not provide per-user exit access rules, automatic failover, or load balancing.

Before adding an exit:

1. Configure `TS_API_KEY_FILE` with a private Tailscale API/OAuth credential that can read the device directory. The picker accepts only currently authorized devices advertising an approved default route; an addition revalidates the device with the API.
2. Set the configured `TS_AUTH_KEY_FILE` to a fresh, unused tagged enrollment key, or a short-lived reusable tagged key while publishing several exits. The controller rereads this private file when adding an exit. The previously consumed one-time bootstrap key cannot enroll another identity. Keep the same restricted gateway tag and Tailnet policy as the original identity.
3. On the **Exit nodes** page, choose a device under **Client-selectable exits** and select **Add to subscriptions**. Each published exit creates an additional gateway identity in Tailscale, with separate persistent state under the existing Tailscale state directory's `exits/ID` child. Ensure the policy permits that identity to use the selected exit and public Internet while denying Tailnet peers and subnet routes.
4. After enrollment and all routed probes succeed, users refresh their existing subscription and choose the desired exit in their VPN client. Enrollment keys are removed from current configuration and superseded revisions before readiness is published. Ordinary restarts use the enrolled identities and do not require an enrollment key.

On systemd installations, update the configured private credential files under `/etc/vpn-gateway/secrets`; supplying a new shell environment variable does not change an already-running controller. An upgrade accepts an explicit `TS_API_KEY_FILE` source path, validates and copies that private file into `/etc/vpn-gateway/secrets/tailscale-api-key`, and configures the controller to read it. Supplying an invalid source fails the upgrade; omitting the source preserves an existing API credential.

To enable the picker on an existing systemd deployment without running an upgrade, create `/etc/vpn-gateway/secrets/tailscale-api-key` with the API credential in a root-owned, singly linked regular file with mode `0400` or `0600`. Create or update the root-owned mode `0600` file `/etc/vpn-gateway/tailscale-api.env` so it contains this path, then restart the controller to load the setting:

```dotenv
TS_API_KEY_FILE="/etc/vpn-gateway/secrets/tailscale-api-key"
```

```bash
sudo systemctl restart vpn-gateway-controller.service
```

On Docker, credentials must be readable through their configured read-only mounts. If you replace a bind-mounted source file atomically, recreate the gateway with the guarded Compose wrapper so it sees the new file. Never paste keys into the administrator form or a command argument.

Revisions written by releases without usage accounting carry no traffic-statistics block in their runtime configuration; they remain valid after an upgrade, and usage accounting starts with the first change committed afterwards (for example a rename), which re-renders the configuration. Administrator additions, removals, and default-exit changes restart the data plane and may briefly interrupt connections. Removing a published exit invalidates its cached connection profiles; users should refresh their subscriptions afterward. Removal does not delete its persistent identity directory or automatically remove the registered gateway device from Tailscale. Retire that unused device in the Tailscale administration console after any rollback window.

Health checks verify every configured exit, including its DNS path. If any exit fails, subscriptions return `503` until all remaining exits are healthy. The administration page continues to allow selecting a working default exit or removing failed additional exits during maintenance. When several exits are unavailable, remove them one at a time: each removal is saved while maintenance remains active, and readiness returns only when the remaining exits all pass their probes. There is no direct gateway egress fallback.

## Upgrades and rollback

Back up `/var/lib/vpn-gateway`, `/etc/vpn-gateway`, `/opt/vpn-gateway`, and the `vpn-gateway*` unit files as one stopped, access-controlled set. Never restore only pointers or selected revision files.

The bare installer records service state, deployment files, the complete protected revision namespace, and atomic pointers before mutation. It holds boot enablement during the upgrade, automatically restores the previous deployment when readiness fails, and replays an interrupted rollback journal on the next run. The reported `/var/backups/vpn-gateway/upgrade-*` directory contains credentials: keep it root-only until the upgraded gateway is verified, then securely retire it after the rollback window.

The administrator dashboard moved from `/` to `/overview`, and `/` is now the public home page; update bookmarks. If the Cloudflare Access bypass for the user portal was created as `/account/*`, change its path to `/account` as the deployment guide now describes, or a completed portal sign-in lands on the administrator Access prompt.

This release supports fresh installations and upgrades of the current schema-v3 WebSocket gateway. Older configuration formats are unsupported and are never converted automatically. Use a separate, empty data directory or Docker volume for a fresh installation; preserve any old deployment data separately. Current-version upgrades retain the protected revision history, users and Tailscale state, with the backup and rollback safeguards described above.

## Troubleshooting

The gateway fails closed on purpose: a broken exit, a rejected configuration or an interrupted change shows up as `503`, a refusal or maintenance, never as traffic leaving the server's own address. Start with the logs.

```bash
docker compose logs --since 1h vpn-gateway cloudflared       # Docker
sudo journalctl -u 'vpn-gateway*' --since '1 hour ago'       # bare metal
```

The controller writes one JSON line on stderr for each operational event. The lines contain only fixed names and error codes, never secrets, tokens or display names.

| Event | Meaning |
| --- | --- |
| `{"event":"readiness","state":"maintenance","reason":"probe-failed",…}` | The 30-second watchdog's routed probe failed. Subscriptions answer `503` until a later probe passes. |
| `{"event":"readiness","state":"maintenance","reason":"recovery-failed",…}` | Recovery could not restart and prove the data plane. |
| `{"event":"readiness","state":"ready","reason":"recovered"}` | A later health check recovered and reopened subscriptions. |
| `{"event":"transaction","outcome":"rejected",…}` | `sing-box check` (or reading the candidate) rejected a change. Nothing was activated. |
| `{"event":"transaction","outcome":"rolled-back",…}` | A change failed its probe and both pointers were restored. |
| `{"event":"transaction","outcome":"rollback-failed",…}` | The rollback could not be proven healthy. The gateway stays in maintenance. |
| `{"event":"credential-retirement-deferred",…}` | An exit change committed, but scrubbing enrollment keys failed. The gateway stays in maintenance and the watchdog retries. |
| `{"event":"audit-append-failed",…}` | A transaction completed but `audit.jsonl` could not be written. Check disk space and the file's ownership. |

| Symptom | Likely cause and action |
| --- | --- |
| Subscriptions return `503`, the dashboard shows maintenance | An exit or its routed DNS is unreachable. Check the latest `readiness` event, confirm every Exit Node is online and approved in Tailscale, and remove a permanently failed additional exit from **Exit nodes**. |
| A change fails and a `transaction` event shows `rejected` | `sing-box check` refused the rendered configuration. Nothing was activated, and `audit.jsonl` records the rejection. |
| A change fails and a `transaction` event shows `rolled-back` | The new configuration did not pass the routed probe. The previous one is running again. Check the exits as for a `503`. |
| "The gateway is busy applying other changes" | More than 16 changes were queued behind a slow transaction. Wait for it to finish, then retry. |
| "This page was out of date" | The page was submitted from a second tab, after a refresh or with the back button. Reload and try again. The session is kept. |
| New exits never appear in **Exit nodes** | The Tailscale API credential is missing or lacks device read access, or the device is not an approved exit node. |
| The gateway container keeps restarting | Run `docker compose logs vpn-gateway`. "Another VPN gateway controller" means a second controller holds the volume. An unsupported-state message means the volume holds an older format, which is never converted. |
| A portal sign-in lands on an Access prompt | The Access bypass was created as `/account/*`. Change it to `/account` (see the deployment guide). |
| Usage totals restarted from zero | `usage.json` could not be loaded and was kept as `usage.json.rejected-<timestamp>`. See [Administration and subscriptions](#administration-and-subscriptions). |

## Verification

On the origin, verify the target, routed egress health, Tunnel edge connection, and loopback-only listeners:

```bash
sudo systemctl --no-pager --full status vpn-gateway.target vpn-gateway-tunnel.service
sudo cloudflared tunnel --metrics 127.0.0.1:20241 ready
sudo node /opt/vpn-gateway/src/runtime/healthcheck.js
sudo ss -ltnp | grep -E ':(443|8443|8080|8081|20241)\b'
```

For public deployments there must be no listener on origin port 443; the other four listeners must show only `127.0.0.1`. From a network outside the server, confirm that the origin public IP refuses the listed ports and that all configured public DNS names resolve only through the Named Tunnel. Test the VPN WebSocket route without challenges, the management Access policy plus application login, and a real subscription client on the administration hostname. Sign in to `/account/login` as a test user, download one client file and generate a new subscription link, confirming `/account` and `/account/login` are reachable without the administrator Access policy and that completing the sign-in lands on the `/account` portal rather than an Access prompt. Open `/` in a private window: with the public-home-page layout it must show the home page with no prompt and no gateway cookie (no `Set-Cookie` for `__Host-vpn_admin_*` or `__Host-vpn_account_*`; cookies such as `__cf_bm` come from Cloudflare features, not from the gateway); with the hostname-wide layout it must show the Access prompt. If retaining a historical subscription hostname, verify its issued URLs too. For an explicitly enabled local Docker deployment, verify its sole published port is host `127.0.0.1:8081`.

Finally, refresh a real client's subscription and compare its observed public IP with each selected Exit Node's egress IP. Select different exits on two clients at once and confirm their traffic follows their respective selections. Stop cloudflared and separately make any configured Exit Node or routed DNS unavailable: Tunnel loss must remove public reachability, while egress loss must keep subscriptions at `503`; neither failure may create direct VPS egress. Remove a failed additional exit through the administration page and confirm readiness recovers when all remaining exits are healthy. Confirm a removed exit's cached profile can no longer connect.

Repository tests and static configuration checks do not prove the external DNS, Cloudflare dashboard policy, provider firewall, origin reachability, or observed Exit-Node IP. Those live checks are intentionally not performed by this repository and remain required before production acceptance.

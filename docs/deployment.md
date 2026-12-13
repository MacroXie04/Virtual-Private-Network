# Deployment

Start with the [prerequisites and secret-file requirements](../README.md#prerequisites). Run the commands below from the repository root. After deployment, complete the [operational verification](operations.md#verification).

Use a fresh data directory or an existing schema-v3 WebSocket gateway. Earlier configuration formats are unsupported; keep their data separate when creating a new deployment.

## Configure the Named Tunnel

Create a [remotely managed Named Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) in the Cloudflare dashboard, then add its [published application routes](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/#2a-publish-an-application). On Docker the addresses are evaluated inside the network namespace shared by the gateway and cloudflared containers.

| Public hostname | Tunnel origin service |
| --- | --- |
| `vpn.example.com` | `http://127.0.0.1:8443` |
| `admin.example.com` | `http://127.0.0.1:8081` — home page, login, dashboard, `/account` portal, and `/s/…` subscriptions |

Both DNS records must point only to the Named Tunnel. Delete any `A` or `AAAA` record that reveals or targets the server. Preserve the original `Host` header. The VPN hostname must remain separate from the site hostname.

For an existing deployment with a separate subscription hostname, retain its existing Tunnel route, for example `sub.example.com` → `http://127.0.0.1:8080`. Previously issued subscription URLs remain valid. Newly generated subscription URLs use the administration site's HTTPS origin. The gateway preserves the old subscription origin in canonical state; do not overwrite it during an upgrade.

For the VPN hostname:

- Enable [WebSockets](https://developers.cloudflare.com/network/websockets/) and disable caching.
- Do not use redirects, JavaScript/browser challenges, or interactive Cloudflare Access. They break VLESS WebSocket clients.
- Apply suitable non-interactive WAF and rate-limit rules, and redact the WebSocket path from edge, proxy, and analytics logs.

Use [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) on the site's management paths as an additional control; application administrator authentication, secure cookies, CSRF checks, exact Host/Origin checks, and rate limits remain required in every layout. Configure `/s/*` so subscription clients can fetch it without interactive Access, browser challenges, or redirects, unless every client supplies supported non-interactive credentials. A hostname-wide interactive policy also blocks subscriptions now that they share the site hostname. End users reach their own portal at `/account` and beneath on the same hostname, every page loads `/assets/*`, and the site root `/` is a constant public home page that links to both realms, reads no cookie and never contacts the controller. Write the portal bypass application as the path `/account` without a wildcard: an [application path](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/) covers itself and, by inheritance, everything beneath it, whereas `/account/*` does not cover `/account` itself, which is exactly where a completed sign-in and the home page send users. A deployment that created the bypass as `/account/*` following an earlier version of this guide must change it to `/account`; until then, completing a portal sign-in lands on the administrator Access prompt. Choose the layout by whether anonymous visitors should reach the home page:

- **Public home page.** Create the administrator application on the management paths `/login`, `/logout`, `/overview`, `/users`, `/exit-nodes`, `/exit-node` and `/public-base` (each without a wildcard, so everything beneath inherits it) and leave the rest of the hostname without an interactive application, so `/`, `/account`, `/assets/*` and `/s/*` are reachable without Access. The application admits only those paths to the administrator pipeline and answers every other path with 404 before reading a cookie or contacting the controller, so nothing outside the application can reach an administrator route.
- **Home page behind Access.** Keep the administrator application on the whole hostname and add more specific applications for `/s/*`, `/account` and `/assets/*` that bypass interactive Access (the more specific path takes precedence), so every administrator route stays covered without enumerating it. A bypass for exactly `/` cannot be expressed, so anonymous visitors to the root see the Access prompt instead of the home page; hand users the `/account/login` address in this layout. Existing deployments keep this layout on upgrade.

In either layout, consider a Cloudflare rate-limiting rule on `/account/login` in addition to the application's own limits. Do not add a Cache Rule that overrides the origin's `cache-control: no-store` on the site hostname; every page, including the home page, is served uncached. Redact subscription-token paths from all logs.

Cloudflare can see traffic at public TLS termination and is part of the trust boundary. Confirm that sustained proxy traffic through a public Tunnel is permitted by the current Cloudflare plan limits and [service-specific terms for Zero Trust Services](https://www.cloudflare.com/service-specific-terms-zero-trust-services/) before production use.

## Docker

Copy `.env.example` to `.env`, then set the VPN and administration hostnames, the independent health hostname, the initial Exit Node, and absolute secret-file paths. `SUBSCRIPTION_PUBLIC_BASE_URL` is optional for fresh initialization and defaults to `https://ADMIN_PUBLIC_HOSTNAME`. Leave `WS_PATH` empty on first bootstrap to generate a high-entropy canonical path. Keep `LOCAL_HTTP_ORIGIN` empty for the public deployment.

The initial exit is retained as the default. To let users choose additional exits, also configure `TS_API_KEY_FILE` and prepare enrollment credentials as described in [exit management](operations.md#let-users-choose-an-exit). Each additional exit enrolls a separate gateway identity in the same Tailnet; allow each identity's gateway tag to use its exit without granting peer or subnet access.

```dotenv
TS_AUTH_KEY_FILE=/root/vpn-secrets/tailscale-auth-key
CLOUDFLARE_TUNNEL_TOKEN_FILE=/root/vpn-secrets/cloudflare-tunnel-token
EXIT_NODE=100.64.0.10
VPN_PUBLIC_HOSTNAME=vpn.example.com
ADMIN_PUBLIC_HOSTNAME=admin.example.com
SUBSCRIPTION_PUBLIC_BASE_URL=
LOCAL_HTTP_ORIGIN=
EGRESS_HEALTH_HOST=health-origin.example.net
WS_PATH=
```

Start through the guarded wrapper, then check both containers:

```bash
sudo ./deploy/docker/compose-up.sh
docker compose ps
docker compose exec -T vpn-gateway node /app/src/runtime/healthcheck.js
docker inspect "$(docker compose ps -q vpn-gateway)" --format '{{json .NetworkSettings.Ports}}'
```

The final inspection of the public deployment must show no published ports. Do not add `ports`, `expose`, or host networking to its base configuration. Never run `docker compose down -v` unless permanent state deletion is intended.

Both containers have memory ceilings, 2 GiB for the gateway and 512 MiB for cloudflared by default, so a leak or traffic spike cannot make the host's OOM killer stop unrelated processes. Each published exit runs its own embedded Tailscale stack, so raise `VPN_GATEWAY_MEMORY_LIMIT` in `.env` when publishing many exits. `CLOUDFLARED_MEMORY_LIMIT` sets the cloudflared limit.

### Back up and restore the Docker volume

The `vpn-data` volume holds the revision repository and both pointers, Tailscale node state, `usage.json` and the audit log. Copy it only while the gateway is stopped: a live copy can capture a half-written candidate or diverged pointers, and the gateway then refuses to start from it. The archive contains credentials, so keep it root-only.

```bash
sudo docker compose stop
VOLUME="$(sudo docker volume ls -q --filter name=vpn-data)"
sudo install -d -m 0700 /root/vpn-backups
sudo docker run --rm --network none --user 0:0 --entrypoint tar \
  -v "$VOLUME":/data:ro -v /root/vpn-backups:/backup vpn-gateway:local \
  -C /data -czpf "/backup/vpn-data-$(date +%Y%m%d%H%M%S).tar.gz" .
sudo ./deploy/docker/compose-up.sh
```

To restore, stop the gateway, take a fresh backup of the current volume as above, then replace the volume's whole contents with one archive. Never restore only pointers or selected revision files.

```bash
sudo docker compose stop
sudo docker run --rm --network none --user 0:0 --entrypoint sh \
  -v "$VOLUME":/data -v /root/vpn-backups:/backup:ro vpn-gateway:local \
  -c 'find /data -mindepth 1 -delete && tar -C /data -xzpf /backup/vpn-data-YYYYMMDDHHMMSS.tar.gz'
sudo ./deploy/docker/compose-up.sh
```

## Local access without Cloudflare

`docker-compose.local.yml` is an explicit override for accessing the administration and subscription site from the Docker host. It publishes only `127.0.0.1:8081`, sets `LOCAL_HTTP_ORIGIN=http://127.0.0.1:8081`, and leaves cloudflared behind the inactive `tunnel` profile. Use a separate Compose project for a separate local data volume:

```bash
CLOUDFLARE_TUNNEL_TOKEN_FILE=/dev/null docker compose \
  --project-name vpn-local \
  -f docker-compose.yml -f docker-compose.local.yml \
  up --detach --build vpn-gateway
```

The `/dev/null` value satisfies base-file interpolation only; no Tunnel service is started or given a credential. This local command does not use the public Tunnel launcher. Tailscale enrollment, approved exits and the routed health target are still required. Open `http://127.0.0.1:8081` for the home page; administrators sign in at `/login` and reach the dashboard, subscription paths are served by the same listener, and users sign in to their portal at `http://127.0.0.1:8081/account/login`.

Local HTTP must be explicitly enabled with a canonical `http` origin whose host is `localhost`, `127.0.0.1`, or `[::1]`. Credentials, paths, query strings, fragments and a trailing slash are rejected; the port must be valid. This mode uses local HTTP authentication cookies while retaining exact Host/Origin and CSRF checks. Keep it on the trusted host and disable it for public deployment. The Docker override allows the site to bind the container interface so host port forwarding can reach it; the published host address remains loopback, and the internal subscription worker remains loopback-only.

This override provides local site access, not a replacement for the VPN's public WSS route. VPN profiles keep their separate configured hostname; using them through Cloudflare still requires the public Tunnel deployment. Remove the local override and keep `LOCAL_HTTP_ORIGIN` empty when deploying the public configuration.

## Bare metal

Install the pinned dependencies from trusted packages first; the installer never downloads executables. Create the Tunnel token source file with a trusted root-only editor, then verify without printing it:

```bash
sudo install -d -o root -g root -m 0700 /root/vpn-secrets
sudo install -o root -g root -m 0600 /dev/null /root/vpn-secrets/cloudflare-tunnel-token
sudo stat -c '%U:%G %a %h %s' /root/vpn-secrets/cloudflare-tunnel-token
/usr/bin/cloudflared --version
```

Place the dashboard-issued token in that file without passing it on a command line or through shell history. The final `stat` result must be `root:root`, mode `600`, one link, and nonzero size. Run the installer with public values and secret *paths* only:

```bash
sudo env \
  TS_AUTH_KEY_FILE=/root/vpn-secrets/tailscale-auth-key \
  CLOUDFLARE_TUNNEL_TOKEN_FILE=/root/vpn-secrets/cloudflare-tunnel-token \
  EXIT_NODE=100.64.0.10 \
  VPN_PUBLIC_HOSTNAME=vpn.example.com \
  ADMIN_PUBLIC_HOSTNAME=admin.example.com \
  EGRESS_HEALTH_HOST=health-origin.example.net \
  bash deploy/systemd/install.sh
```

The installer validates and atomically copies the Tunnel token to `/etc/vpn-gateway/secrets/cloudflare-tunnel-token`, creates the isolated `vpn-tunnel` identity, and supplies the token through systemd `LoadCredential`; the raw token is never placed in cloudflared's arguments. `vpn-gateway.target` owns the Tunnel lifecycle. Its local metrics/readiness endpoint is `127.0.0.1:20241`. Both launchers restrict cloudflared to fatal-only logs because request-error URLs can contain a subscription token or WebSocket path. The installer does not change Cloudflare, DNS, provider-firewall, or host-firewall configuration.

The administration and subscription services retain separate identities and file permissions. systemd reads the root-only `/etc/vpn-gateway/admin.env` for both services; it contains only the public administration hostname and optional local HTTP origin. The administration service forwards subscriptions to the fixed internal port `8080` and does not gain permission to read projections. The installer preserves an existing local origin unless `LOCAL_HTTP_ORIGIN` is explicitly supplied; use an explicit empty value to disable it. This setting enables loopback site access on bare metal without changing its Tunnel lifecycle or listener bindings.

## Firewall and network boundary

Cloudflare must be the only public application ingress. Deny unsolicited inbound traffic at both the provider firewall/security group and the host firewall; if management access is unavoidable, restrict it to a separately approved source or private management plane. In particular, never allow inbound TCP `443`, `8443`, `8080`, `8081`, or `20241` to the server.

Allow the outbound DNS, HTTPS, Cloudflare Tunnel, and Tailscale control/DERP/STUN traffic required by current vendor documentation. Do not force VPN payload traffic through a host-level direct route: every published profile and its DNS traffic route through the corresponding Tailscale endpoint, with the original endpoint retained as the default.

“No public inbound exposure” means the server may retain a public IP while all unsolicited inbound paths are denied. “No public IP assigned” is different: the provider must supply outbound NAT so cloudflared, Tailscale control/DERP, DNS, package updates, and any required APIs remain reachable.

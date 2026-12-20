// The compose files of the dummy's five stacks, for the mock host's seeded stacks (`mock-seed.ts`).

export const COMPOSE: Record<string, string> = {
	jellyfin: `services:
  jellyfin:
    image: jellyfin/jellyfin:10.10.3
    environment:
      - TZ=\${TZ}
    expose:
      - 8096
    volumes:
      - jellyfin_config:/config
      - jellyfin_cache:/cache
  vaapi-helper:
    image: ghcr.io/jellyfin/jellyfin-vaapi-helper:1.2
volumes:
  jellyfin_config: {}
  jellyfin_cache: {}
`,
	nextcloud: `services:
  app:
    image: nextcloud:30-apache
    expose:
      - 80
  db:
    image: postgres:16-alpine
    environment:
      - POSTGRES_PASSWORD=\${POSTGRES_PASSWORD:?set a password}
  redis:
    image: redis:7-alpine
`,
	vaultwarden: `services:
  vaultwarden:
    image: vaultwarden/server:1.32.5
    expose:
      - 80
  caddy:
    image: caddy:2-alpine
`,
	immich: `services:
  immich-server:
    image: ghcr.io/immich-app/immich-server:v1.118.2
    expose:
      - 2283
  immich-machine-learning:
    image: ghcr.io/immich-app/immich-machine-learning:v1.118.2
  database:
    image: tensorchord/pgvecto-rs:pg14-v0.2.0
  redis:
    image: redis:7-alpine
`,
	tracker: `services:
  app:
    image: tracker-app:0.8.2
  db:
    image: postgres:16-alpine
  cache:
    image: redis:7-alpine
`,
};

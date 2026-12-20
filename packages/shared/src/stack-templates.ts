/**
 * The compose templates of the new-stack wizard (a short, curated list; bundled, never fetched). Rules every template
 * keeps, and `stack-templates.test.ts` / the server's `templates.test.ts` enforce:
 *  - every image is pinned to a version tag (never `latest`, never a bare name) with a comment naming the pin;
 *  - named volumes only: no bind mounts, no docker socket, no devices;
 *  - no privileges (`privileged`, `cap_add`, host networking or PID, `security_opt`), no published host ports (the
 *    wizard's Publishing step reaches a service by its exposed port);
 *  - a secret the file needs is a variable with no default (`${NAME:?...}`), set in the wizard's Environment step.
 * Choosing a template only fills the compose editor: the normal risk check and approval gate decide what may run.
 */

export interface StackTemplate {
	id: string;
	title: string;
	/** One sentence for the picker. */
	description: string;
	/** The stack name the wizard suggests while the name is still untouched. */
	suggestedName: string;
	/** Variables of the file that have no default: the Environment step asks for them. */
	variables: { name: string; secret: boolean; hint: string }[];
	compose: string;
}

export const STACK_TEMPLATES: readonly StackTemplate[] = [
	{
		id: "whoami",
		title: "whoami",
		description:
			"A tiny web service that answers with its host name and the request it got. Good for trying out names and access.",
		suggestedName: "whoami",
		variables: [],
		compose: `services:
  whoami:
    # pinned: traefik/whoami v1.10.3 (a few MB, no state)
    image: traefik/whoami:v1.10.3
    restart: unless-stopped
    expose:
      - "80"
`,
	},
	{
		id: "nginx",
		title: "nginx web server",
		description:
			"The nginx web server with its default page; the site lives in a volume you can fill later.",
		suggestedName: "web",
		variables: [],
		compose: `services:
  web:
    # pinned: nginx 1.28.0 on Alpine (the stable branch)
    image: nginx:1.28.0-alpine
    restart: unless-stopped
    expose:
      - "80"
    volumes:
      - site:/usr/share/nginx/html

volumes:
  site:
`,
	},
	{
		id: "static-files",
		title: "Static file server",
		description:
			"Serves the files of a volume over HTTP with BusyBox. Small and without configuration.",
		suggestedName: "files",
		variables: [],
		compose: `services:
  files:
    # pinned: BusyBox 1.37.0 (its httpd serves /www)
    image: busybox:1.37.0
    restart: unless-stopped
    # a first start writes a one-line page so the folder is not empty; files you add later are left alone
    command:
      - sh
      - -c
      - "[ -e /www/index.html ] || echo '<h1>It works</h1>' > /www/index.html; exec httpd -f -p 8080 -h /www"
    expose:
      - "8080"
    volumes:
      - www:/www

volumes:
  www:
`,
	},
	{
		id: "postgres",
		title: "PostgreSQL",
		description:
			"A PostgreSQL 17 database for other stacks. It is not published; reach it by the stack's name on the Docker network.",
		suggestedName: "postgres",
		variables: [
			{
				name: "POSTGRES_PASSWORD",
				secret: true,
				hint: "The password of the postgres user. Set it as a secret in the Environment step.",
			},
		],
		compose: `services:
  db:
    # pinned: PostgreSQL 17.5 on Alpine. A new major version needs a dump and restore, not just a new tag.
    image: postgres:17.5-alpine
    restart: unless-stopped
    environment:
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?set a password in the Environment step}
    expose:
      - "5432"
    volumes:
      - pgdata:/var/lib/postgresql/data

volumes:
  pgdata:
`,
	},
	{
		id: "redis",
		title: "Redis",
		description:
			"A Redis 7 key-value store with persistence on. Not published; for other stacks on the Docker network.",
		suggestedName: "redis",
		variables: [],
		compose: `services:
  redis:
    # pinned: Redis 7.4.3 on Alpine
    image: redis:7.4.3-alpine
    restart: unless-stopped
    # saves a snapshot after 60 s with at least one change, and appends every write
    command: ["redis-server", "--save", "60", "1", "--appendonly", "yes"]
    expose:
      - "6379"
    volumes:
      - data:/data

volumes:
  data:
`,
	},
	{
		id: "uptime-kuma",
		title: "Uptime Kuma",
		description:
			"A self-hosted status monitor with a web page: watch your services and get told when one is down.",
		suggestedName: "uptime-kuma",
		variables: [],
		compose: `services:
  kuma:
    # pinned: Uptime Kuma 1.23.16 (the 1.x line)
    image: louislam/uptime-kuma:1.23.16
    restart: unless-stopped
    expose:
      - "3001"
    volumes:
      - data:/app/data

volumes:
  data:
`,
	},
	{
		id: "vaultwarden",
		title: "Vaultwarden",
		description:
			'A Bitwarden-compatible password server. Sign-ups are off. For your own account, set SIGNUPS_ALLOWED to "true" in the file for the first start, register, then set it back to "false" and deploy again.',
		suggestedName: "vaultwarden",
		variables: [],
		compose: `services:
  vaultwarden:
    # pinned: Vaultwarden 1.34.1
    image: vaultwarden/server:1.34.1
    restart: unless-stopped
    environment:
      # off, so nobody can sign up. For your own account: "true" for the first start, register, then "false" again
      SIGNUPS_ALLOWED: "false"
    expose:
      - "80"
    volumes:
      - data:/data

volumes:
  data:
`,
	},
];

export const findStackTemplate = (id: string): StackTemplate | undefined =>
	STACK_TEMPLATES.find((t) => t.id === id);

import { Writable } from "node:stream";
import { describe, expect, test } from "vitest";
import {
	detectDatabases,
	engineOfEnv,
	engineOfImage,
	probeEnvKeys,
} from "./detect.js";
import { ENV_KEYS_SCRIPT } from "./scripts.js";
import type { DumpTransport } from "./transport.js";

describe("engineOfImage", () => {
	const table: [string, "postgres" | "mysql" | "mariadb" | null][] = [
		["postgres:16-alpine", "postgres"],
		["postgres", "postgres"],
		["docker.io/library/postgres:17@sha256:" + "a".repeat(64), "postgres"],
		["postgis/postgis:16-3.4", "postgres"],
		["timescale/timescaledb:2.15.0-pg16", "postgres"],
		["timescale/timescaledb-ha:pg16", "postgres"],
		["tensorchord/pgvecto-rs:pg14-v0.2.0", "postgres"],
		["pgvector/pgvector:pg16", "postgres"],
		["bitnami/postgresql:16", "postgres"],
		["ghcr.io/immich-app/postgres:14-vectorchord0.3.0", "postgres"],
		["mysql:8.4", "mysql"],
		["mysql/mysql-server:8.0", "mysql"],
		["percona/percona-server:8.0", "mysql"],
		["mariadb:11", "mariadb"],
		["lscr.io/linuxserver/mariadb:latest", "mariadb"],
		["bitnami/mariadb:11.4", "mariadb"],
		["redis:7-alpine", null],
		["nginx:1.27", null],
		["prodrigestivill/postgres-backup-local:14", null],
		["dpage/pgadmin4:8", null],
		["adminer:4", null],
		["phpmyadmin:5", null],
		["mongo:7", null],
		["tracker-app:0.8.2", null],
	];
	test.each(table)("%s is %s", (image, engine) => {
		expect(engineOfImage(image)).toBe(engine);
	});
});

describe("engineOfEnv", () => {
	test("a server's own variables name its engine when the port is the engine's", () => {
		expect(engineOfEnv(["POSTGRES_PASSWORD", "PATH"], ["5432/tcp"])).toBe(
			"postgres",
		);
		expect(
			engineOfEnv(["MYSQL_ROOT_PASSWORD", "MYSQL_DATABASE"], ["3306/tcp"]),
		).toBe("mysql");
		expect(engineOfEnv(["MARIADB_ROOT_PASSWORD", "PATH"], ["3306/tcp"])).toBe(
			"mariadb",
		);
		expect(engineOfEnv(["MARIADB_RANDOM_ROOT_PASSWORD"], ["3306/tcp"])).toBe(
			"mariadb",
		);
	});

	test("an app that only holds the connection settings is not a database", () => {
		expect(
			engineOfEnv(
				["POSTGRES_HOST", "POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD"],
				["80/tcp"],
			),
		).toBeNull();
		expect(
			engineOfEnv(["POSTGRES_PASSWORD", "POSTGRES_USER"], ["8080->80/tcp"]),
		).toBeNull();
		expect(engineOfEnv(["PATH", "HOME"], ["5432/tcp"])).toBeNull();
	});
});

describe("detectDatabases", () => {
	test("by image name, by environment keys, never twice, nothing for the rest", () => {
		const found = detectDatabases([
			{ service: "db", container: "aaaaaaaaaaaa", image: "postgres:16" },
			{ service: "cache", container: "bbbbbbbbbbbb", image: "redis:7" },
			{
				service: "store",
				container: "cccccccccccc",
				image: "registry.example/custom-db:1",
				envKeys: ["MARIADB_ROOT_PASSWORD"],
				ports: ["3306/tcp"],
			},
			{ service: "web", container: "dddddddddddd", image: "nextcloud:30" },
			{ service: "stopped-db", container: null, image: "mysql:8" },
		]);
		expect(found).toEqual([
			{ service: "db", container: "aaaaaaaaaaaa", engine: "postgres" },
			{ service: "store", container: "cccccccccccc", engine: "mariadb" },
			{ service: "stopped-db", container: null, engine: "mysql" },
		]);
	});

	test("the image wins over the environment", () => {
		expect(
			detectDatabases([
				{
					service: "db",
					container: "aaaaaaaaaaaa",
					image: "mariadb:11",
					envKeys: ["MYSQL_ROOT_PASSWORD"],
					ports: ["3306/tcp"],
				},
			])[0]?.engine,
		).toBe("mariadb");
	});
});

describe("probeEnvKeys", () => {
	const transport = (
		stdout: string,
		code = 0,
	): DumpTransport & {
		calls: string[][];
	} => {
		const calls: string[][] = [];
		return {
			calls,
			async exec(_container, argv, options) {
				calls.push(argv);
				if (options.stdout instanceof Writable) options.stdout.write(stdout);
				return { code, stderr: "" };
			},
		};
	};

	test("runs the fixed script and returns the names it prints", async () => {
		const t = transport("PATH\nPOSTGRES_PASSWORD\n\nHOME\nbad name\n");
		const keys = await probeEnvKeys(
			t,
			"aaaaaaaaaaaa",
			new AbortController().signal,
		);
		expect(keys).toEqual(["PATH", "POSTGRES_PASSWORD", "HOME"]);
		expect(t.calls).toEqual([["sh", "-c", ENV_KEYS_SCRIPT]]);
	});

	test("nothing when the command fails or the container cannot be reached", async () => {
		expect(
			await probeEnvKeys(
				transport("A\n", 127),
				"aaaaaaaaaaaa",
				new AbortController().signal,
			),
		).toEqual([]);
		const broken: DumpTransport = {
			async exec() {
				throw new Error("no such container");
			},
		};
		expect(
			await probeEnvKeys(broken, "aaaaaaaaaaaa", new AbortController().signal),
		).toEqual([]);
	});

	test("a line of a value that happens to look like text is not a key", async () => {
		const keys = await probeEnvKeys(
			transport("GOOD_KEY\nvalue with spaces=x\n-----BEGIN KEY-----\n"),
			"aaaaaaaaaaaa",
			new AbortController().signal,
		);
		expect(keys).toEqual(["GOOD_KEY"]);
	});
});

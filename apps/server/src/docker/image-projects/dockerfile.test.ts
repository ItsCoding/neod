import { describe, expect, test } from "vitest";
import { assertBuildFlags, parseBaseImage } from "./dockerfile.js";

describe("parseBaseImage", () => {
	test("one stage: the image of FROM", () => {
		expect(parseBaseImage("FROM debian:13-slim\nRUN true\n")).toBe(
			"debian:13-slim",
		);
	});

	test("the instruction is case-insensitive and flags, comments and blank lines are skipped", () => {
		expect(
			parseBaseImage(
				"# syntax=docker/dockerfile:1\n\n# a comment\nfrom --platform=linux/amd64 alpine:3.20 as base\n",
			),
		).toBe("alpine:3.20");
	});

	test("multi-stage: the base of the last stage, following a stage name to the image behind it", () => {
		const text = [
			"FROM golang:1.24 AS build",
			"RUN go build",
			"FROM debian:13-slim AS runtime",
			"COPY --from=build /out /out",
			"FROM runtime",
			"CMD true",
		].join("\n");
		expect(parseBaseImage(text)).toBe("debian:13-slim");
	});

	test("multi-stage: a last stage with its own image is that image", () => {
		const text =
			"FROM node:22 AS build\nRUN true\nFROM nginx:1.27\nCOPY --from=build /a /a\n";
		expect(parseBaseImage(text)).toBe("nginx:1.27");
	});

	test("a stage name is matched without regard to case", () => {
		expect(parseBaseImage("FROM alpine:3.20 AS Base\nFROM base\n")).toBe(
			"alpine:3.20",
		);
	});

	test("ARG defaults before the first FROM are substituted", () => {
		expect(
			parseBaseImage(
				"ARG VERSION=13\nARG VARIANT=slim\nFROM debian:${VERSION}-$VARIANT\n",
			),
		).toBe("debian:13-slim");
		expect(parseBaseImage('ARG TAG="3.20"\nFROM alpine:${TAG}\n')).toBe(
			"alpine:3.20",
		);
		expect(parseBaseImage("FROM alpine:${TAG:-3.19}\n")).toBe("alpine:3.19");
	});

	test("scratch has no base image", () => {
		expect(parseBaseImage("FROM scratch\nCOPY a /a\n")).toBeNull();
		expect(parseBaseImage("FROM golang AS b\nFROM scratch\n")).toBeNull();
	});

	test("an unresolved variable gives null", () => {
		expect(parseBaseImage("FROM debian:${VERSION}\n")).toBeNull();
		expect(parseBaseImage("ARG V\nFROM debian:$V\n")).toBeNull();
	});

	test("a line continuation joins the instruction", () => {
		expect(parseBaseImage("FROM \\\n  debian:13-slim \\\n  AS x\n")).toBe(
			"debian:13-slim",
		);
	});

	test("no FROM gives null", () => {
		expect(parseBaseImage("")).toBeNull();
		expect(parseBaseImage("RUN true\n")).toBeNull();
	});
});

// final review M-3: a build never gets the host network or an insecure sandbox, whatever the Dockerfile asks for
describe("assertBuildFlags", () => {
	const refused = (text: string) => {
		try {
			assertBuildFlags(text);
		} catch (error) {
			return error as { code?: string; message: string };
		}
		return null;
	};

	test("RUN --network=host and --security=insecure are refused, in any spelling", () => {
		for (const text of [
			"FROM busybox\nRUN --network=host wget http://127.0.0.1:8080\n",
			"FROM busybox\nrun --NETWORK=HOST true\n",
			'FROM busybox\nRUN --network="host" true\n',
			"FROM busybox\nRUN --network host true\n",
			"FROM busybox\nRUN --mount=type=cache,target=/c --network=host true\n",
			"FROM busybox\nRUN \\\n  --network=host \\\n  true\n",
			"# escape=`\nFROM busybox\nRUN `\n  --network=host true\n",
			"FROM busybox\nRUN --network=$NET true\n",
			"FROM busybox\nRUN --security=insecure true\n",
			"FROM busybox\nONBUILD RUN --network=host true\n",
		]) {
			const error = refused(text);
			expect(error, text).not.toBeNull();
			expect(error?.code, text).toBe("INVALID");
		}
		expect(refused("FROM busybox\nRUN --network=host true\n")?.message).toBe(
			"The Dockerfile asks for the host network (RUN --network=host); builds here never get it",
		);
		expect(
			refused("FROM busybox\nRUN --security=insecure true\n")?.message,
		).toBe(
			"The Dockerfile asks for an insecure build (RUN --security=insecure); builds here never get it",
		);
	});

	test("the default and no network, the sandbox and a command that only mentions the flag are fine", () => {
		for (const text of [
			"FROM busybox\nRUN true\n",
			"FROM busybox\nRUN --network=none true\n",
			"FROM busybox\nRUN --network=default true\n",
			"FROM busybox\nRUN --security=sandbox true\n",
			"FROM busybox\nRUN docker run --network=host x\n",
			"FROM busybox\n# RUN --network=host true\nRUN true\n",
			"FROM busybox\nCMD --network=host\n",
		]) {
			expect(refused(text), text).toBeNull();
		}
	});
});

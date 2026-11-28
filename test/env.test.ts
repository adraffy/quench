import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalEnvFile, loadEnvFiles, parseEnv } from "../src/env.ts";
import { etherscanKeySource, verifierAvailability } from "../src/verify.ts";

test("parseEnv", () => {
	expect(
		parseEnv(`
# comment
A=1
export B = two
C="quoted # not a comment"
D='single'
E=value # trailing comment
F=
bad line
`),
	).toEqual({ A: "1", B: "two", C: "quoted # not a comment", D: "single", E: "value", F: "" });
});

test("globalEnvFile honors QUENCH_CONFIG_DIR, then XDG_CONFIG_HOME", () => {
	expect(globalEnvFile({ QUENCH_CONFIG_DIR: "/q" })).toBe("/q/.env");
	expect(globalEnvFile({ XDG_CONFIG_HOME: "/x" })).toBe("/x/quench/.env");
});

test("loadEnvFiles: shell > project .env > global .env", () => {
	const root = mkdtempSync(join(tmpdir(), "quench-env-"));
	const global = join(root, "global");
	mkdirSync(global);
	writeFileSync(join(root, ".env"), "PROJECT_ONLY=p\nBOTH=project\nSHELL=project\n");
	writeFileSync(join(global, ".env"), "GLOBAL_ONLY=g\nBOTH=global\nSHELL=global\n");
	const env: Record<string, string | undefined> = { QUENCH_CONFIG_DIR: global, SHELL: "shell" };
	const sources = loadEnvFiles(root, env);
	expect(env.PROJECT_ONLY).toBe("p");
	expect(env.GLOBAL_ONLY).toBe("g");
	expect(env.BOTH).toBe("project");
	expect(env.SHELL).toBe("shell");
	expect(sources.GLOBAL_ONLY).toBe(join(global, ".env"));
	expect(sources.BOTH).toBe(join(root, ".env"));
	expect(sources.SHELL).toBeUndefined();
});

test("etherscanKeySource", () => {
	const config = (etherscan: unknown) => ({ etherscan }) as never;
	expect(etherscanKeySource(config(null), {}, { ETHERSCAN_API_KEY: "k" })).toBe("environment");
	expect(etherscanKeySource(config(null), { ETHERSCAN_API_KEY: "/g/.env" }, { ETHERSCAN_API_KEY: "k" })).toBe("/g/.env");
	expect(etherscanKeySource(config({ sepolia: { key: "${MY_KEY}" } }), {}, {})).toBeUndefined();
	expect(etherscanKeySource(config({ sepolia: { key: "${MY_KEY}" } }), {}, { MY_KEY: "k" })).toBe("foundry.toml [etherscan] sepolia");
	expect(etherscanKeySource(config({ mainnet: { key: "literal" } }), {}, {})).toBe("foundry.toml [etherscan] mainnet");
	expect(verifierAvailability(config(null), {}, {}).etherscan).toMatch(/no Etherscan API key/);
});

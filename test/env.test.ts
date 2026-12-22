import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalEnvFile, loadEnvFiles, parseEnv } from "../src/env.ts";
import { blockscoutTarget, linkExplorer } from "../src/blockscout.ts";
import { challengeHint, cleanOutput, etherscanKeySource, runVerify, verifierAvailability, verifyEnv } from "../src/verify.ts";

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

test("Blockscout: available when the chain has an explorer", async () => {
	const { blockscoutExplorer } = await import("../src/blockscout.ts");
	const config = { etherscan: null } as never;
	expect(verifierAvailability(config, {}, {}, { explorer: "https://base.blockscout.com/", chainId: 8453 }).blockscout).toBeNull();
	expect(verifierAvailability(config, {}, {}, { chainId: 59144 }).blockscout).toMatch(/QUENCH_BLOCKSCOUT_59144/);
	// your own instance wins over the registry (no network needed)
	expect(await blockscoutExplorer(31337, { QUENCH_BLOCKSCOUT_31337: "https://scout.example" })).toEqual({ url: "https://scout.example/", hosted: false });
});

test("Blockscout: a key goes through their API host, only for explorers they run", () => {
	const theirs = { url: "https://eth.blockscout.com/", hosted: true };
	expect(blockscoutTarget(1, theirs)).toEqual({ url: "https://eth.blockscout.com/api/" });
	expect(blockscoutTarget(1, theirs, "proapi_x")).toEqual({ url: "https://api.blockscout.com/v2/api?chain_id=1", key: "proapi_x" });
	expect(blockscoutTarget(1, { url: "https://scout.example/", hosted: false }, "proapi_x")).toEqual({ url: "https://scout.example/api/" });
	expect(challengeHint({ hosted: true, hasKey: false }).needsKey).toBe(true);
	expect(challengeHint({ hosted: true, hasKey: true }).needsKey).toBeUndefined();
	expect(challengeHint({ hosted: false, hasKey: false }).needsKey).toBeUndefined();
});

test("linkExplorer: the one preferred, else whichever the chain has", () => {
	const [scan, scout] = ["https://etherscan.io", "https://eth.blockscout.com/"];
	expect(linkExplorer("etherscan", scan, scout)).toBe(scan);
	expect(linkExplorer("blockscout", scan, scout)).toBe("https://eth.blockscout.com");
	expect(linkExplorer("blockscout", scan, undefined)).toBe(scan);
	expect(linkExplorer("etherscan", undefined, scout)).toBe("https://eth.blockscout.com");
	expect(linkExplorer("etherscan", undefined, undefined)).toBeUndefined();
});

test("Blockscout never gets the Etherscan key", () => {
	const env = { ETHERSCAN_API_KEY: "secret", VERIFIER_API_KEY: "other" };
	// forge prefers VERIFIER_API_KEY, even empty, over the environment's and foundry.toml's Etherscan keys
	expect(verifyEnv(env, "blockscout").VERIFIER_API_KEY).toBe("");
	expect(verifyEnv(env, "blockscout", "proapi_x").VERIFIER_API_KEY).toBe("proapi_x");
	expect(verifyEnv(env, "etherscan")).toBe(env);
});

test("runVerify notices an explorer that answers with a browser check, and hides keys", async () => {
	const dir = mkdtempSync(join(tmpdir(), "quench-forge-"));
	const forge = join(dir, "forge");
	writeFileSync(forge, `#!/bin/sh\necho "key $VERIFIER_API_KEY"\necho 'res="<!DOCTYPE html><title>Just a moment...</title></html>"' >&2\nexit 1\n`, { mode: 0o755 });
	const env = verifyEnv({ PATH: process.env.PATH }, "blockscout", "proapi_secret");
	expect(await runVerify(dir, [], env, forge)).toEqual({ ok: false, challenged: true, output: 'key …\nres="(an HTML page)"' });
});

test("forge's output, cleaned for the page", () => {
	const raw = `Verifying on blockscout...\n\x1b[2m2026-12-21T23:53:06.301492Z\x1b[0m \x1b[31mERROR\x1b[0m \x1b[2metherscan\x1b[0m\x1b[2m:\x1b[0m Failed to deserialize response: expected value at line 1 column 1 \x1b[3mres\x1b[0m\x1b[2m=\x1b[0m"<!DOCTYPE html><html><title>Just a moment...</title></html>"\nError: https://x/?apikey=proapi_secret`;
	expect(cleanOutput(raw, ["proapi_secret", undefined, ""])).toBe('Verifying on blockscout...\nERROR etherscan: Failed to deserialize response: expected value at line 1 column 1 res="(an HTML page)"\nError: https://x/?apikey=…');
});

test("summarizeBuild", async () => {
	const { summarizeBuild } = await import("../src/project.ts");
	const s = summarizeBuild(`Compiling 3 files with Solc 0.8.38
Solc 0.8.38 finished in 19.94ms
Compiler run successful with warnings:
Warning (2072): Unused local variable.
warning[locked-ether]: contract can receive ETH but has no mechanism to send it out
note[mixed-case-variable]: something`);
	expect(s.compiled).toEqual({ files: 3, solc: ["solc 0.8.38"] });
	expect(summarizeBuild("Compiling 5 files with Solar 0.8.39\nSolar 0.8.39 finished in 40.22ms").compiled).toEqual({ files: 5, solc: ["Solar 0.8.39"] });
	expect(s.warnings).toEqual(["2072: Unused local variable."]);
	expect(s.lints).toEqual(["locked-ether", "mixed-case-variable"]);
	expect(summarizeBuild("No files changed, compilation skipped").compiled).toBeNull();
});

test("setGlobalEnv keeps other lines and replaces the key", async () => {
	const { setGlobalEnv } = await import("../src/env.ts");
	const dir = mkdtempSync(join(tmpdir(), "quench-genv-"));
	writeFileSync(join(dir, ".env"), "OTHER=1\nETHERSCAN_API_KEY=old\n");
	setGlobalEnv("ETHERSCAN_API_KEY", "new", { QUENCH_CONFIG_DIR: dir });
	expect(parseEnv(readFileSync(join(dir, ".env"), "utf8"))).toEqual({ OTHER: "1", ETHERSCAN_API_KEY: "new" });
	setGlobalEnv("ETHERSCAN_API_KEY", null, { QUENCH_CONFIG_DIR: dir });
	expect(parseEnv(readFileSync(join(dir, ".env"), "utf8"))).toEqual({ OTHER: "1" });
});

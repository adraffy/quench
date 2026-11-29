import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

test("Blockscout: available when the chain has an explorer", async () => {
	const { blockscoutExplorer } = await import("../src/blockscout.ts");
	const config = { etherscan: null } as never;
	expect(verifierAvailability(config, {}, {}, { explorer: "https://base.blockscout.com/", chainId: 8453 }).blockscout).toBeNull();
	expect(verifierAvailability(config, {}, {}, { chainId: 59144 }).blockscout).toMatch(/QUENCH_BLOCKSCOUT_59144/);
	// your own instance wins over the registry (no network needed)
	expect(await blockscoutExplorer(31337, { QUENCH_BLOCKSCOUT_31337: "https://scout.example" })).toBe("https://scout.example/");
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

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXAMPLE, startAnvil, startKeyApi, tempProject } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function quench(...args: string[]) {
	return quenchEnv({}, ...args);
}

function quenchEnv(env: Record<string, string | undefined>, ...args: string[]) {
	const p = Bun.spawnSync([process.execPath, CLI, ...args], { env: { ...process.env, NO_COLOR: "1", ...env }, cwd: tmpdir() });
	return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

/** The same without blocking, for a server running in this process. */
async function quenchAsync(env: Record<string, string | undefined>, ...args: string[]) {
	const p = Bun.spawn([process.execPath, CLI, ...args], { env: { ...process.env, NO_COLOR: "1", ...env }, cwd: tmpdir(), stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	return { code, out, err };
}

test("quench rpc: save by asking the URL for its chain id, list, remove", async () => {
	const dir = mkdtempSync(join(tmpdir(), "quench-config-"));
	const env = { QUENCH_CONFIG_DIR: dir, QUENCH_RPC_31337: undefined };
	const anvil = await startAnvil();
	try {
		expect(quenchEnv(env, "rpc").out).toContain("no saved RPCs");
		const saved = quenchEnv(env, "rpc", anvil.url);
		expect(saved.code).toBe(0);
		expect(saved.out).toContain("as the RPC for Anvil (31337)");
		expect(readFileSync(join(dir, ".env"), "utf8")).toBe(`QUENCH_RPC_31337=${anvil.url}\n`);
		expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
		expect(quenchEnv(env, "rpc").out).toMatch(/Anvil \(31337\)\s+http:\/\/127\.0\.0\.1/);
		expect(quenchEnv(env, "rpc", anvil.url, "--chain", "sepolia").err).toContain("is Anvil (31337), not sepolia");
		expect(quenchEnv(env, "rpc", anvil.url, "-c", "sepolia").err).toContain("is Anvil (31337), not sepolia");
		expect(quenchEnv(env, "rpc", "not-a-url").err).toContain("not an RPC URL");
		// the shell overrides a saved value; rm still forgets the saved one, and says so
		const rm = quenchEnv({ ...env, QUENCH_RPC_31337: "http://shell" }, "rpc", "rm", "31337");
		expect(rm.out).toContain("removed the saved RPC for Anvil (31337)");
		expect(rm.out).toContain("still set by your shell");
		expect(quenchEnv(env, "rpc", "rm", "31337").err).toContain("no RPC for Anvil (31337) is saved");
	} finally {
		anvil.stop();
	}
}, 30_000);

test("quench etherscan: check and save, show masked, remove", async () => {
	const keys = startKeyApi();
	try {
		const env = { QUENCH_CONFIG_DIR: mkdtempSync(join(tmpdir(), "quench-config-")), ETHERSCAN_API_KEY: undefined, QUENCH_KEY_API: keys.url };
		expect((await quenchAsync(env, "etherscan")).out).toContain("no Etherscan API key");
		expect((await quenchAsync(env, "etherscan", "bad key!")).err).toContain("doesn't look like an Etherscan API key");
		expect((await quenchAsync(env, "etherscan", "ABCDEFGHIJ0000000000")).err).toContain("Etherscan doesn't recognize this key; it wasn't saved");
		expect((await quenchAsync(env, "etherscan")).out).toContain("no Etherscan API key");
		expect((await quenchAsync(env, "etherscan", "ABCDEFGHIJ1234567890")).out).toContain("saved the Etherscan API key");
		const shown = (await quenchAsync(env, "etherscan")).out;
		expect(shown).toContain("ABCD…7890");
		expect(shown).toContain("✓ works: 99,978 of 100,000 calls left today");
		expect((await quenchAsync({ ...env, ETHERSCAN_API_KEY: "SHELLKEY12345678" }, "etherscan")).out).toContain("SHEL…5678 (shell)");
		expect((await quenchAsync(env, "etherscan", "rm")).out).toContain("removed the saved Etherscan API key");
		expect((await quenchAsync(env, "etherscan", "rm")).err).toContain("no Etherscan API key is saved");
	} finally {
		keys.stop();
	}
}, 30_000);

test("unknown commands get a suggestion, not the script-mode message", () => {
	const r = quench("update");
	expect(r.code).toBe(1);
	expect(r.err).toContain('unknown command "update"');
	expect(r.err).toContain("did you mean quench upgrade?");
	expect(r.err).not.toContain("script");
	expect(quench("upgrad").err).toContain("did you mean quench upgrade?");
	expect(quench("frobnicate").err).not.toContain("did you mean");
});

test("a .ts argument is a script; a missing one is a clear error", () => {
	const r = quench("deploy/nope.ts", "--dry");
	expect(r.code).toBe(1);
	expect(r.err).toContain("no such script: deploy/nope.ts");
});

test("plan options without a plan are an error", () => {
	const r = quench("--dry");
	expect(r.code).toBe(1);
	expect(r.err).toContain("--dry, --json, --from and --set are for plans");
});

test("unknown options point at --help", () => {
	const r = quench("--bogus");
	expect(r.code).toBe(1);
	expect(r.err).toContain("--bogus");
	expect(r.err).toContain("quench --help");
});

test("commands take no extra arguments", () => {
	expect(quench("upgrade", "now").err).toContain("`quench upgrade` takes no arguments");
});

test("version / --version", () => {
	for (const arg of ["version", "--version"]) {
		const r = quench(arg);
		expect(r.code).toBe(0);
		expect(r.out).toMatch(/^quench \d+\.\d+\.\d+ .*git checkout/);
	}
});

test("upgrade from a checkout says to git pull", () => {
	const r = quench("upgrade");
	expect(r.code).toBe(0);
	expect(r.out).toContain("git pull");
});

test("quench types: writes the types and, with no tsconfig.json, one that maps \"quench\" to them", () => {
	const p = tempProject(EXAMPLE);
	const env = { QUENCH_CONFIG_DIR: mkdtempSync(join(tmpdir(), "quench-config-")) };
	try {
		rmSync(join(p.dir, "tsconfig.json")); // the example has one, for its own plans
		const r = quenchEnv(env, "types", "--root", p.dir);
		expect(r.code).toBe(0);
		expect(r.out).toContain(".quench/quench.d.ts");
		expect(r.out).toContain('tsconfig.json (maps "quench" to the types)');
		expect(existsSync(join(p.dir, ".quench", "quench.d.ts"))).toBe(true);
		const tsconfig = JSON.parse(readFileSync(join(p.dir, "tsconfig.json"), "utf8"));
		expect(tsconfig.compilerOptions.paths.quench).toEqual(["./.quench/quench.d.ts"]);
		expect(tsconfig.include).toEqual(["deploy/**/*.ts", ".quench"]);
		// again: nothing to set up
		expect(quenchEnv(env, "types", "--root", p.dir).out).not.toContain("tsconfig.json");
	} finally {
		p.cleanup();
	}
}, 120_000);

test("quench blockscout: check (on a chain) and save, show masked, remove", async () => {
	const keys = startKeyApi();
	try {
		const env = { QUENCH_CONFIG_DIR: mkdtempSync(join(tmpdir(), "quench-config-")), BLOCKSCOUT_API_KEY: undefined, QUENCH_KEY_API: keys.url };
		expect((await quenchAsync(env, "blockscout")).out).toContain("no Blockscout API key");
		expect((await quenchAsync(env, "blockscout", "ABCDEFGHIJ1234567890")).err).toContain("doesn't look like a Blockscout API key (they start with proapi_)");
		// a plan that leaves out a chain is worth saying, not refusing
		const saved = (await quenchAsync(env, "blockscout", "proapi_abcdefghijkl", "--chain", "base")).out;
		expect(saved).toContain("won't serve it on Base");
		expect(saved).toContain("saved the Blockscout API key");
		const shown = (await quenchAsync(env, "blockscout")).out;
		expect(shown).toContain("proa…ijkl");
		expect(shown).toContain("✓ works on Ethereum");
		expect((await quenchAsync(env, "blockscout", "rm")).out).toContain("removed the saved Blockscout API key");
	} finally {
		keys.stop();
	}
}, 30_000);

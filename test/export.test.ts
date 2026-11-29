import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordedChains, recordsOnDisk, renderExport } from "../src/export.ts";
import { tempProject } from "./helpers.ts";

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const C = "0x00000000000000000000000000000000000000c3";
const ABI = [{ type: "function", name: "symbol", inputs: [], outputs: [{ type: "string", name: "" }], stateMutability: "view" }];

let p: ReturnType<typeof tempProject>;

function record(chainId: number, label: string, version: number, address: string, block: number) {
	const dir = join(p.dir, "deployments", String(chainId), label);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `v${version}.json`), JSON.stringify({
		address, abi: ABI, args: [], transactionHash: `0x${"ab".repeat(32)}`, artifact: `src/${label}.sol:${label}`,
		chainId, block, txIndex: 0, timestamp: "2026-11-29T10:00:00Z", method: "create2", codeHash: "0x", argsEncoded: "0x",
		compiler: { version: "0.8.30", optimizer: { enabled: true, runs: 200 }, viaIR: false }, verified: {},
	}));
}

beforeAll(() => {
	p = tempProject();
	record(1, "Token", 1, A, 10);
	record(1, "Token", 2, B, 20);
	record(8453, "Vault", 1, C, 5);
	mkdirSync(join(p.dir, "deployments", "1", ".pending"), { recursive: true });
});
afterAll(() => p.cleanup());

describe("export", () => {
	test("finds the recorded chains", () => {
		expect(recordedChains(p.dir)).toEqual([1, 8453]);
	});

	test("json: each label's latest version, by chain", () => {
		const j = JSON.parse(renderExport("json", recordsOnDisk(p.dir)));
		expect(j["1"].Token).toMatchObject({ address: B, version: 2, contract: "src/Token.sol:Token", block: 20 });
		expect(j["8453"].Vault.address).toBe(C);
		expect(j["1"].Token.abi).toBeUndefined();
	});

	test("json --all lists every version; --abi adds the ABI", () => {
		const j = JSON.parse(renderExport("json", recordsOnDisk(p.dir, [1]), { all: true, abi: true }));
		expect(j["1"].Token.map((t: { version: number }) => t.version)).toEqual([1, 2]);
		expect(j["1"].Token[0].abi).toEqual(ABI);
		expect(j["8453"]).toBeUndefined();
	});

	test("md: a table per chain with explorer links", () => {
		const md = renderExport("md", recordsOnDisk(p.dir));
		expect(md).toContain("## Ethereum (1)");
		expect(md).toContain(`| Token | v2 | Token | [\`${B}\`](https://etherscan.io/address/${B}) | 2026-11-29 |`);
		expect(md).toContain("## Base (8453)");
		expect(md).not.toContain(A);
	});

	test("ts: importable constants", async () => {
		const file = join(p.dir, "deployments.ts");
		writeFileSync(file, renderExport("ts", recordsOnDisk(p.dir), { abi: true }));
		const m = await import(file);
		expect(m.deployments[1].Token).toBe(B);
		expect(m.deployments[8453].Vault).toBe(C);
		expect(m.abis.Token).toEqual(ABI);
		expect(() => renderExport("ts", recordsOnDisk(p.dir), { all: true })).toThrow("--all");
	});

	test("the CLI writes a file, or prints", () => {
		const out = join(p.dir, "addresses.md");
		const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli.ts"), "export", "md", "--root", p.dir, "--chain", "base", "--out", out], { env: process.env });
		expect(r.exitCode).toBe(0);
		expect(readFileSync(out, "utf8")).toContain(C);
		const json = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli.ts"), "export", "--root", p.dir], { env: process.env });
		expect(JSON.parse(json.stdout.toString())["1"].Token.address).toBe(B);
		const bad = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli.ts"), "export", "xml", "--root", p.dir], { env: process.env });
		expect(bad.exitCode).toBe(1);
		expect(bad.stderr.toString()).toContain('unknown format "xml"');
	});
});

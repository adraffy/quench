import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Contract } from "../src/artifacts.ts";
import { loadArtifacts } from "../src/artifacts.ts";
import type { Context } from "../src/deploy.ts";
import { changedContracts, OutWatch } from "../src/outwatch.ts";
import { loadProject, run } from "../src/project.ts";
import { tempProject } from "./helpers.ts";

const c = (name: string, bytecode: string, category: Contract["category"] = "src") =>
	({ fqn: `src/X.sol:${name}`, name, category, deployable: true, bytecode }) as Contract;

describe("changedContracts", () => {
	test("src contracts with different, new or missing bytecode", () => {
		const before = [c("A", "0x01"), c("B", "0x02"), c("C", "0x03"), c("T", "0x04", "test")];
		const after = [c("A", "0x01"), c("B", "0x22"), c("D", "0x05"), c("T", "0x44", "test")];
		expect(changedContracts(before, after)).toEqual(["B", "C", "D"]);
	});
});

describe("OutWatch", () => {
	let p: ReturnType<typeof tempProject>;
	let ctx: Context;
	let watch: OutWatch;
	const forge = async (...args: string[]) => expect((await run(["forge", ...args], p.dir)).code).toBe(0);
	/** two checks: a change counts once out/ has settled */
	const check = () => {
		watch.check();
		watch.check();
	};

	beforeAll(async () => {
		p = tempProject();
		const project = await loadProject(p.dir);
		ctx = { project, contracts: loadArtifacts(project) } as Context;
		watch = new OutWatch(ctx, { canBuild: true });
	});
	afterAll(() => p.cleanup());

	test("nothing changed", () => {
		check();
		expect(watch.status()).toMatchObject({ rev: 0, changed: [], at: null });
	});

	test("a build that only touches tests isn't a change", async () => {
		mkdirSync(join(p.dir, "test"), { recursive: true });
		writeFileSync(join(p.dir, "test", "Extra.t.sol"), "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0;\ncontract Extra {}\n");
		await forge("build");
		check();
		expect(watch.status().changed).toEqual([]);
	});

	test("forge build after editing src", async () => {
		const loaded = ctx.contracts;
		appendFileSync(join(p.dir, "src", "Fixtures.sol"), "\n// edited\n");
		await forge("build");
		check();
		const s = watch.status();
		expect(s.changed).toEqual(expect.arrayContaining(["A", "B", "Owned"]));
		expect(s.at).toBeNumber();
		expect(ctx.contracts).toBe(loaded); // still the build quench loaded
	});

	test("rebuild loads the new artifacts", async () => {
		const old = ctx.contracts.find((x) => x.name === "A")!.bytecode;
		await watch.rebuild();
		expect(watch.status()).toMatchObject({ rev: 1, changed: [], at: null, rebuilding: false, error: null });
		expect(ctx.contracts.find((x) => x.name === "A")!.bytecode).not.toBe(old);
		check();
		expect(watch.status().changed).toEqual([]);
	});

	test("forge clean removes everything", async () => {
		await forge("clean");
		check();
		expect(watch.status().changed).toEqual(expect.arrayContaining(["A", "B", "Owned", "Reverter"]));
	});

	test("a failed rebuild keeps the loaded build and says why", async () => {
		const loaded = ctx.contracts;
		appendFileSync(join(p.dir, "src", "Fixtures.sol"), "\nthis is not solidity\n");
		await expect(watch.rebuild()).rejects.toThrow("forge build");
		expect(watch.status().error).toContain("forge build");
		expect(ctx.contracts).toBe(loaded);
	});
});

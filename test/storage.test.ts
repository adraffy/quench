// Storage layouts: from the artifact when foundry.toml asks forge to write it, else `forge inspect`
// (which reads the sources as they are now, so an edit since the build is flagged).

import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { cleanLayout, parseLayout, storageLayout } from "../src/storage.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

let anvil: Awaited<ReturnType<typeof startAnvil>>;
let project: ReturnType<typeof tempProject>;
let ctx: AppContext;
const contract = (name: string) => ctx.contracts.find((c) => c.name === name)!;

beforeAll(async () => {
	anvil = await startAnvil();
	project = tempProject(EXAMPLE);
	ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
}, 60_000);
afterAll(() => {
	ctx?.cleanup();
	anvil?.stop();
	project?.cleanup();
});

test("solc's layout: each variable with its type's name and size", () => {
	expect(parseLayout({
		storage: [{ label: "owner", slot: "0", offset: 0, type: "t_address", contract: "src/A.sol:A" }],
		types: { t_address: { label: "address", numberOfBytes: "20", encoding: "inplace" } },
	})).toEqual([{ name: "owner", slot: "0", offset: 0, type: "address", bytes: 20, contract: "src/A.sol:A" }]);
	// solc gives null types when there are no variables
	expect(parseLayout(cleanLayout({ storage: [], types: null }))).toEqual([]);
});

test("from forge inspect: packed variables share a slot", async () => {
	const layout = await storageLayout(ctx.project, contract("Registry"));
	expect(layout).toEqual({
		from: "forge inspect",
		variables: [
			{ name: "owner", slot: "0", offset: 0, type: "address", bytes: 20, contract: "src/Registry.sol:Registry" },
			{ name: "mode", slot: "0", offset: 20, type: "enum Registry.Mode", bytes: 1, contract: "src/Registry.sol:Registry" },
			{ name: "records", slot: "1", offset: 0, type: "mapping(bytes32 => address)", bytes: 32, contract: "src/Registry.sol:Registry" },
		],
	});
	expect((await storageLayout(ctx.project, contract("Stats"))).variables).toEqual([]);
}, 60_000);

test("a source edited since the build: the layout is of the edit, and says so", async () => {
	const file = join(project.dir, "src", "Vault.sol");
	writeFileSync(file, readFileSync(file, "utf8").replace("uint256 public cap;", "uint256 public cap;\n    uint64 public extra;"));
	const layout = await storageLayout(ctx.project, contract("Vault"));
	expect(layout.edited).toBe(true);
	expect(layout.variables.map((v) => v.name)).toEqual(["owner", "cap", "extra", "totalDeposits", "deposits"]);
}, 60_000);

test("from the artifact, when forge wrote it there", async () => {
	const c = contract("Treasury");
	const file = join(project.dir, c.artifactFile);
	const artifact = JSON.parse(readFileSync(file, "utf8"));
	artifact.storageLayout = { storage: [{ label: "boss", slot: "0", offset: 0, type: "t_address", contract: c.fqn }], types: { t_address: { label: "address", numberOfBytes: "20" } } };
	writeFileSync(file, JSON.stringify(artifact));
	expect(await storageLayout(ctx.project, c)).toEqual({ from: "artifact", variables: [{ name: "boss", slot: "0", offset: 0, type: "address", bytes: 20, contract: c.fqn }] });
});

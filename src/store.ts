import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { Abi, Address, Hex } from "viem";
import { selectorsOf } from "./artifacts.ts";
import type { ProxyInfo } from "./proxy.ts";
import type { UpgradeRecord } from "./proxyupgrade.ts";
import { QuenchError } from "./errors.ts";
import { toJSON } from "./json.ts";
import type { Enums } from "./values.ts";

export type DeploymentRecord = {
	// hardhat-deploy compatible
	address: Address;
	abi: Abi;
	args: unknown[];
	/** absent on an adopted record whose creating transaction couldn't be found */
	transactionHash?: Hex;
	receipt?: {
		from: Address;
		to: Address | null;
		contractAddress: Address | null;
		transactionIndex: number;
		gasUsed: string;
		effectiveGasPrice: string;
		blockHash: Hex;
		blockNumber: number;
		status: 1 | 0;
	};
	bytecode: Hex;
	deployedBytecode: Hex;
	metadata: string;
	// quench
	/** the quench version that wrote the record (absent on records written before quench stamped it) */
	quench?: string;
	label: string;
	version: number;
	artifact: string;
	chainId: number;
	block: number;
	txIndex: number;
	/** absent on an imported record whose block couldn't be found (its `block` is then 0) */
	timestamp?: string;
	deployer?: Address;
	/** recorded from code already at its CREATE2 address (deployed earlier, or by someone else), not from a deployment quench sent */
	adopted?: true;
	/** deployed by something else and imported (src/import.ts): from which tool's file, or by address */
	imported?: { from: "hardhat-deploy" | "forge" | "address"; file?: string };
	/** absent on an imported record that a contract created, or whose transaction couldn't be found */
	method?: "create2" | "create3" | "create";
	salt?: Hex;
	value?: string;
	/** the libraries linked into the code, by fully qualified name ("src/Lib.sol:Lib") */
	libraries?: Record<string, Address>;
	/** member names of the enums in `abi`, as they were when it was deployed (absent when there are none, or they weren't known) */
	enums?: Enums;
	/** an ERC-1967 proxy: `abi` is its implementation's, and this says which (and the call it was deployed with) */
	proxy?: ProxyInfo;
	/** a proxy's upgrades, oldest first (the record keeps its address and version; `abi` and `proxy` follow the latest) */
	upgrades?: UpgradeRecord[];
	codeHash: Hex;
	/** absent on an imported record whose constructor arguments aren't known (`args` is then empty) */
	argsEncoded?: Hex;
	/** absent on an imported record whose file didn't say */
	compiler?: { version: string; optimizer: { enabled: boolean; runs: number }; evmVersion?: string; viaIR: boolean };
	verified: Record<string, boolean>;
};

export type StoredDeployment = DeploymentRecord & {
	file: string;
	selectors: Hex[];
	/** From the real chain's records, shown on an anvil fork; can't be modified. */
	readonly?: boolean;
	/** Lives in a temp dir for a throwaway anvil chain. */
	ephemeral?: boolean;
};

export type StoreOptions = {
	/** Where new records are written (default: <root>/deployments/<chainId>). */
	dir?: string;
	/** Extra records to load read-only (e.g. the real chain's, on a fork). */
	baseDir?: string | string[];
	/** Records in `dir` are throwaway (anvil). */
	ephemeral?: boolean;
};

const LABEL_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const FILE_RE = /^v([1-9]\d*)\.json$/;

export function validateLabel(label: string) {
	if (!LABEL_RE.test(label) || label.length > 100) {
		return `invalid label "${label}" (letters, digits, "_", "-", "." only; can't start with "." or "-")`;
	}
}

export class Store {
	readonly dir: string;
	private records: StoredDeployment[] = [];

	readonly baseDirs: string[];
	readonly ephemeral: boolean;

	constructor(
		readonly root: string,
		readonly chainId: number,
		opts: StoreOptions = {},
	) {
		this.dir = opts.dir ?? join(root, "deployments", String(chainId));
		this.baseDirs = opts.baseDir === undefined ? [] : [opts.baseDir].flat();
		this.ephemeral = !!opts.ephemeral;
		this.reload();
	}

	private show(file: string) {
		const r = relative(this.root, file);
		return r.startsWith("..") ? file : r;
	}

	private load(dir: string, flags: { readonly?: boolean; ephemeral?: boolean }): StoredDeployment[] {
		const records: StoredDeployment[] = [];
		let labels: string[] = [];
		try {
			labels = readdirSync(dir, { withFileTypes: true })
				.filter((e) => e.isDirectory() && e.name !== "runs" && !e.name.startsWith("."))
				.map((e) => e.name);
		} catch {}
		for (const label of labels) {
			for (const name of readdirSync(join(dir, label))) {
				const m = name.match(FILE_RE);
				if (!m) continue;
				const file = join(dir, label, name);
				let r: DeploymentRecord;
				try {
					r = JSON.parse(readFileSync(file, "utf8"));
				} catch (err) {
					throw new QuenchError(`could not parse ${this.show(file)}: ${(err as Error).message}`);
				}
				// the path is the source of truth for label + version
				r.label = label;
				r.version = Number(m[1]);
				records.push({ ...r, file: this.show(file), selectors: selectorsOf(r.abi ?? []), ...flags });
			}
		}
		return records;
	}

	reload() {
		const own = this.load(this.dir, this.ephemeral ? { ephemeral: true } : {});
		const key = (r: StoredDeployment) => `${r.label}@${r.version}`;
		const mine = new Set(own.map(key));
		// a base record updated here (a proxy upgraded on a fork) is overridden by its copy in `dir`
		const records = [...this.baseDirs.flatMap((d) => this.load(d, { readonly: true })).filter((r) => !mine.has(key(r))), ...own];
		records.sort((a, b) => a.block - b.block || a.txIndex - b.txIndex || a.label.localeCompare(b.label) || a.version - b.version);
		this.records = records;
	}

	all(): StoredDeployment[] {
		return this.records;
	}

	versions(label: string): StoredDeployment[] {
		return this.records.filter((r) => r.label === label).sort((a, b) => a.version - b.version);
	}

	get(label: string, version: number) {
		return this.records.find((r) => r.label === label && r.version === version);
	}

	latest(label: string) {
		return this.versions(label).at(-1);
	}

	nextVersion(label: string) {
		return (this.latest(label)?.version ?? 0) + 1;
	}

	/** Why `label` at `version` can't be newly deployed, or undefined if it can. */
	checkNewVersion(label: string, version: number): string | undefined {
		const bad = validateLabel(label);
		if (bad) return bad;
		if (!Number.isSafeInteger(version) || version < 1) return `version must be a positive integer`;
		const existing = this.get(label, version);
		if (existing) return `${label} v${version} is already deployed at ${existing.address} (${existing.file})`;
		const latest = this.latest(label);
		if (latest && version < latest.version) {
			return `versions must increase: ${label} is already at v${latest.version}, so a new deployment must be v${latest.version + 1} or higher`;
		}
	}

	/** Deployments whose ABI includes every given selector. */
	implementing(selectors: Hex[]) {
		const want = selectors.map((s) => s.toLowerCase());
		return this.records.filter((r) => {
			const have = new Set(r.selectors.map((s) => s.toLowerCase()));
			return want.every((s) => have.has(s));
		});
	}

	/** Write a new record. Fails if the file already exists. */
	write(record: DeploymentRecord): StoredDeployment {
		const bad = this.checkNewVersion(record.label, record.version);
		if (bad) throw new QuenchError(bad);
		const dir = join(this.dir, record.label);
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `v${record.version}.json`);
		const tmp = join(dir, `.v${record.version}.${process.pid}.${Date.now()}.tmp`);
		writeFileSync(tmp, toJSON(record, 2) + "\n");
		try {
			linkSync(tmp, file); // atomic, and fails if the file exists
		} catch (err) {
			throw new QuenchError(`could not write ${relative(this.root, file)}: ${(err as Error).message}`);
		} finally {
			unlinkSync(tmp);
		}
		this.reload();
		return this.get(record.label, record.version)!;
	}

	/**
	 * Update fields of an existing record: its verification, or a proxy's upgrade. On a throwaway
	 * chain (a fork), a read-only record from the real chain is updated as a copy in `dir`.
	 */
	update(label: string, version: number, patch: Partial<Pick<DeploymentRecord, "verified" | "abi" | "enums" | "proxy" | "upgrades">>) {
		const r = this.get(label, version);
		if (!r) throw new QuenchError(`no record for ${label} v${version}`);
		if (r.readonly && !this.ephemeral) throw new QuenchError(`${label} v${version} is read-only here`);
		const file = isAbsolute(r.file) ? r.file : join(this.root, r.file);
		const data: DeploymentRecord = JSON.parse(readFileSync(file, "utf8"));
		Object.assign(data, patch);
		const dest = r.readonly ? join(this.dir, label, `v${version}.json`) : file;
		mkdirSync(join(dest, ".."), { recursive: true });
		const tmp = `${dest}.${process.pid}.tmp`;
		writeFileSync(tmp, toJSON(data, 2) + "\n");
		renameSync(tmp, dest);
		this.reload();
	}
}

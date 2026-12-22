import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Parse a .env file: `KEY=value`, `export KEY=value`, quotes, `#` comments. No interpolation. */
export function parseEnv(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
		if (!m) continue;
		let value = m[2]!;
		const q = value[0];
		if ((q === '"' || q === "'") && value.lastIndexOf(q) > 0) {
			value = value.slice(1, value.lastIndexOf(q));
			if (q === '"') value = value.replace(/\\n/g, "\n").replace(/\\"/g, '"');
		} else {
			value = value.replace(/\s+#.*$/, "").trim();
		}
		out[m[1]!] = value;
	}
	return out;
}

/** quench's global config folder: $QUENCH_CONFIG_DIR, else $XDG_CONFIG_HOME/quench, else ~/.config/quench. */
export function globalConfigDir(env = process.env) {
	return env.QUENCH_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "quench");
}

export function globalEnvFile(env = process.env) {
	return join(globalConfigDir(env), ".env");
}

/**
 * Fill in unset environment variables from the project's .env, then quench's global
 * .env. Never overrides what's already set, so: shell > project .env > global .env.
 * Returns which file each newly set variable came from.
 */
export function loadEnvFiles(root: string, env: Record<string, string | undefined> = process.env) {
	const sources: Record<string, string> = {};
	for (const file of [join(root, ".env"), globalEnvFile(env as NodeJS.ProcessEnv)]) {
		if (!existsSync(file)) continue;
		let vars: Record<string, string>;
		try {
			vars = parseEnv(readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		for (const [k, v] of Object.entries(vars)) {
			if (env[k] === undefined) {
				env[k] = v;
				sources[k] = file;
			}
		}
	}
	return sources;
}

/**
 * Set (or with `value === null`, remove) a variable in quench's global .env.
 * Keeps other lines; the file is created with owner-only permissions.
 */
export function setGlobalEnv(key: string, value: string | null, env = process.env) {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid variable name ${key}`);
	if (value !== null && /[\r\n]/.test(value)) throw new Error("value can't contain newlines");
	const file = globalEnvFile(env);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : [];
	const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
	const kept = lines.filter((l) => !re.test(l));
	while (kept.length && kept.at(-1) === "") kept.pop();
	if (value !== null) kept.push(`${key}=${/[\s#"']/.test(value) ? JSON.stringify(value) : value}`);
	writeFileSync(file, kept.length ? kept.join("\n") + "\n" : "", { mode: 0o600 });
	chmodSync(file, 0o600);
	return file;
}

/** The variable holding a chain's default RPC: QUENCH_RPC_<chainId> (`quench rpc <url>` saves it). */
export const rpcVar = (chainId: number) => `QUENCH_RPC_${chainId}`;

/** The variable holding who plans on a chain are simulated as by default: QUENCH_FROM_<chainId> (e.g. its Safe). */
export const fromVar = (chainId: number) => `QUENCH_FROM_${chainId}`;

/** The API keys quench can save (Settings, `quench etherscan`, `quench blockscout`). */
export type ApiKey = { name: string; what: string; format: RegExp };
export const API_KEYS = {
	etherscan: { name: "ETHERSCAN_API_KEY", what: "Etherscan API key", format: /^[A-Za-z0-9]{10,100}$/ },
	blockscout: { name: "BLOCKSCOUT_API_KEY", what: "Blockscout API key", format: /^proapi_[\w-]{8,200}$/ },
} satisfies Record<string, ApiKey>;

export const notAKey = (k: ApiKey) => `that doesn't look like ${/^E/.test(k.what) ? "an" : "a"} ${k.what}${k.name === API_KEYS.blockscout.name ? " (they start with proapi_)" : ""}`;

/** "ABCD…7890" */
export const maskKey = (key: string) => (key.length > 8 ? `${key.slice(0, 4)}…${key.slice(-4)}` : "…");

/** quench's global settings (non-secret preferences), from settings.json in the config folder. */
export type Settings = {
	showPrices: boolean;
	/** where the page's address and transaction links go: Etherscan (or the main explorer viem lists for the chain), or Blockscout */
	explorer: "etherscan" | "blockscout";
};
const DEFAULT_SETTINGS: Settings = { showPrices: true, explorer: "etherscan" };

export function readSettings(env = process.env): Settings {
	try {
		return { ...DEFAULT_SETTINGS, ...JSON.parse(readFileSync(join(globalConfigDir(env), "settings.json"), "utf8")) };
	} catch {
		return { ...DEFAULT_SETTINGS };
	}
}

export function writeSettings(patch: Partial<Settings>, env = process.env): Settings {
	const next = { ...readSettings(env), ...patch };
	const dir = globalConfigDir(env);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, "settings.json"), JSON.stringify(next, null, 2) + "\n");
	return next;
}

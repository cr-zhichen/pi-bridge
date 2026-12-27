import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { DATA_DIR } from "./config.ts";

const LATEST_URL = `https://registry.npmjs.org/${pkg.name.replace("/", "%2f")}/latest`;

export interface NpmUpdatePlan {
	command: string;
	args: string[];
	envPath: string;
	shell: boolean;
}

export interface NpmUpdatePlanOptions {
	mainPath?: string;
	dataDir?: string;
	execPath?: string;
	pathEnv?: string;
	platform?: NodeJS.Platform;
}

/** 查询 npm 上最新的正式版本；网络不通或查询失败时返回 undefined。 */
export async function latestVersion(): Promise<string | undefined> {
	try {
		const response = await fetch(LATEST_URL, {
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return undefined;
		}
		return ((await response.json()) as { version: string }).version;
	} catch {
		return undefined;
	}
}

/** candidate 是否比 current 新。版本号格式为 x.y.z，可带 -rc.1 这类预发布后缀。 */
export function isNewer(candidate: string, current: string): boolean {
	const [candidateCore = "", candidatePre] = candidate.split("-", 2);
	const [currentCore = "", currentPre] = current.split("-", 2);
	const a = candidateCore.split(".").map(Number);
	const b = currentCore.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		if ((a[i] ?? 0) !== (b[i] ?? 0)) {
			return (a[i] ?? 0) > (b[i] ?? 0);
		}
	}
	// 同一版本号下，正式版比预发布版新
	return candidatePre === undefined && currentPre !== undefined;
}

function safeRealpath(filePath: string): string {
	if (!filePath) {
		return "";
	}
	try {
		return realpathSync(filePath);
	} catch {
		return filePath;
	}
}

/**
 * 计算 npm 升级命令：
 * - 位于 ~/.pi-bridge/prefix 托管安装目录内时，使用对应 --prefix 原地更新；
 * - 始终将当前 node 所在目录置于 PATH 首位，优先使用同目录自带的 npm，
 *   同时避免 Windows shell: true 下把含空格的绝对路径作为命令名。
 */
export function buildNpmUpdatePlan(
	version: string,
	options: NpmUpdatePlanOptions = {},
): NpmUpdatePlan {
	const platform = options.platform ?? process.platform;
	const pathMod = platform === "win32" ? win32 : posix;
	const mainPath = options.mainPath ?? safeRealpath(process.argv[1] ?? "");
	const dataDir = options.dataDir ?? DATA_DIR;
	const execPath = options.execPath ?? process.execPath;
	const pathEnv = options.pathEnv ?? process.env.PATH ?? "";

	const managedPrefix = pathMod.resolve(dataDir, "prefix");
	let inManagedPrefix = false;
	if (mainPath) {
		const normalizedMain = pathMod.resolve(mainPath);
		const rel =
			platform === "win32"
				? pathMod.relative(
						managedPrefix.toLowerCase(),
						normalizedMain.toLowerCase(),
					)
				: pathMod.relative(managedPrefix, normalizedMain);
		inManagedPrefix =
			rel !== "" &&
			rel !== ".." &&
			!rel.startsWith(`..${pathMod.sep}`) &&
			!pathMod.isAbsolute(rel);
	}

	const args = inManagedPrefix
		? [
				"install",
				"-g",
				"--ignore-scripts",
				"--no-fund",
				"--no-audit",
				"--prefix",
				managedPrefix,
				`${pkg.name}@${version}`,
			]
		: ["install", "-g", `${pkg.name}@${version}`];

	const execDir = execPath ? pathMod.dirname(execPath) : "";
	const sep = platform === "win32" ? ";" : ":";
	const envPath = execDir
		? pathEnv
			? `${execDir}${sep}${pathEnv}`
			: execDir
		: pathEnv;

	return {
		command: "npm",
		args,
		envPath,
		// Windows 上 npm 是 npm.cmd，需要通过 shell 运行
		shell: platform === "win32",
	};
}

/** 用 npm 全局或托管前缀安装指定版本，npm 的输出直接显示在终端。 */
export function installVersion(version: string): void {
	const plan = buildNpmUpdatePlan(version);
	try {
		execFileSync(plan.command, plan.args, {
			stdio: "inherit",
			shell: plan.shell,
			env: { ...process.env, PATH: plan.envPath },
		});
	} catch {
		throw new Error("安装失败，请根据上面 npm 的输出处理后重试");
	}
}

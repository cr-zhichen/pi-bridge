import { execFileSync, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { DATA_DIR } from "./config.ts";

const LATEST_URL = `https://registry.npmjs.org/${pkg.name.replace("/", "%2f")}/latest`;
const DEFAULT_INSTALL_TIMEOUT_MS = 300_000;
const MAX_INSTALL_ERROR_CHARS = 2_000;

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

/** 从打包后的 JS 运行时才允许自动原地更新；源码直跑（.ts）时跳过。 */
export function canSelfUpdate(
	mainPath = safeRealpath(process.argv[1] ?? ""),
): boolean {
	return Boolean(mainPath) && !/\.[cm]?ts$/i.test(mainPath);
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

/** 异步安装指定版本，供后台自动更新使用，避免阻塞事件循环和 WebSocket 心跳。 */
export function installVersionAsync(
	version: string,
	options: NpmUpdatePlanOptions & { timeoutMs?: number } = {},
): Promise<void> {
	const plan = buildNpmUpdatePlan(version, options);
	const timeoutMs = options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
	return new Promise((resolve, reject) => {
		const child = spawn(plan.command, plan.args, {
			shell: plan.shell,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, PATH: plan.envPath },
			windowsHide: true,
		});
		let tail = "";
		let timedOut = false;
		let settled = false;
		const appendOutput = (chunk: Buffer | string) => {
			tail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (tail.length > MAX_INSTALL_ERROR_CHARS) {
				tail = tail.slice(-MAX_INSTALL_ERROR_CHARS);
			}
		};
		child.stdout?.on("data", appendOutput);
		child.stderr?.on("data", appendOutput);

		const timer = setTimeout(() => {
			timedOut = true;
			child.kill();
		}, timeoutMs);
		timer.unref();

		const done = (error?: Error) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			if (error) {
				reject(error);
			} else {
				resolve();
			}
		};

		child.on("error", (error) => done(error));
		child.on("close", (code, signal) => {
			if (code === 0) {
				done();
				return;
			}
			if (timedOut) {
				done(new Error(`安装超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
				return;
			}
			const detail = tail.trim();
			const status =
				code !== null ? `退出码 ${code}` : `信号 ${signal ?? "未知"}`;
			done(new Error(detail ? `${status}：${detail}` : status));
		});
	});
}

export interface AutoUpdaterDeps {
	currentVersion: string;
	canAutoUpdate: boolean;
	getLatestVersion: () => Promise<string | undefined>;
	isAutoUpdateEnabled: () => Promise<boolean | undefined>;
	install: (version: string) => Promise<void>;
	isBusy: () => boolean;
	restart: () => Promise<void> | void;
	log: (message: string) => void;
}

export interface AutoUpdater {
	check: () => Promise<void>;
	onRemoteToggle: (enabled: boolean) => Promise<void>;
	onIdle: () => void;
	stop: () => void;
}

/** 协调后台自动检查、异步安装与空闲重启的状态机。 */
export function createAutoUpdater(deps: AutoUpdaterDeps): AutoUpdater {
	let stopped = false;
	let checking = false;
	let restarting = false;
	let queuedCheck = false;
	let toggleSeq = 0;
	let knownEnabled: boolean | undefined;
	let pendingRestartVersion: string | undefined;
	let failedVersion: string | undefined;

	const tryRestart = () => {
		if (stopped || restarting || !pendingRestartVersion || deps.isBusy()) {
			return;
		}
		restarting = true;
		void Promise.resolve(deps.restart());
	};

	const runOnce = async (useKnownEnabled: boolean) => {
		const seqBefore = toggleSeq;
		const latest = await deps.getLatestVersion();
		if (stopped || !latest || !isNewer(latest, deps.currentVersion)) {
			return;
		}
		if (!deps.canAutoUpdate) {
			deps.log(`发现新版本 ${latest}，运行 pi-bridge update 更新`);
			return;
		}

		let effectiveEnabled: boolean | undefined;
		if (useKnownEnabled || toggleSeq !== seqBefore) {
			effectiveEnabled = knownEnabled;
		} else {
			const fetched = await deps.isAutoUpdateEnabled();
			if (stopped) {
				return;
			}
			if (toggleSeq !== seqBefore) {
				effectiveEnabled = knownEnabled;
			} else {
				if (typeof fetched === "boolean") {
					knownEnabled = fetched;
				}
				effectiveEnabled = fetched ?? knownEnabled;
			}
		}

		if (!effectiveEnabled) {
			if (effectiveEnabled === false) {
				deps.log(`发现新版本 ${latest}，运行 pi-bridge update 更新`);
			}
			return;
		}
		if (failedVersion === latest) {
			return;
		}
		deps.log(`发现新版本 ${latest}，正在自动更新`);
		try {
			await deps.install(latest);
			if (stopped) {
				return;
			}
			pendingRestartVersion = latest;
			deps.log(
				deps.isBusy()
					? `已更新到 ${latest}，等待当前任务完成后重启后台服务`
					: `已更新到 ${latest}，正在重启后台服务`,
			);
		} catch (error) {
			failedVersion = latest;
			deps.log(
				`自动更新到 ${latest} 失败：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	const runLoop = async (initialUseKnownEnabled: boolean) => {
		if (stopped || checking || pendingRestartVersion || restarting) {
			return;
		}
		checking = true;
		let useKnown = initialUseKnownEnabled;
		try {
			do {
				queuedCheck = false;
				await runOnce(useKnown);
				useKnown = true;
			} while (
				queuedCheck &&
				!stopped &&
				!pendingRestartVersion &&
				!restarting
			);
		} finally {
			checking = false;
		}
		tryRestart();
	};

	return {
		check: () => runLoop(false),
		onRemoteToggle: async (enabled: boolean) => {
			toggleSeq++;
			knownEnabled = enabled;
			if (!enabled) {
				queuedCheck = false;
				return;
			}
			failedVersion = undefined;
			if (checking) {
				queuedCheck = true;
				return;
			}
			await runLoop(true);
		},
		onIdle: () => {
			tryRestart();
		},
		stop: () => {
			stopped = true;
			queuedCheck = false;
		},
	};
}

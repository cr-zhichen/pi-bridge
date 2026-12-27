import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../../server/src/protocol.ts";
import { isNewer } from "./update.ts";

/** 本机 Pi 的 SDK，以及它所用的模型与工具接口。 */
export interface PiSdk {
	sdk: typeof import("@earendil-works/pi-coding-agent");
	core: typeof import("@earendil-works/pi-agent-core");
	cliPath: string;
	ai: {
		getSupportedThinkingLevels(
			model: NonNullable<AgentSession["model"]>,
		): ThinkingLevel[];
	};
}

const PACKAGE = "@earendil-works/pi-coding-agent";
const CORE_PACKAGE = "@earendil-works/pi-agent-core";
const AI_PACKAGE = "@earendil-works/pi-ai";
const MAX_WRAPPER_BYTES = 16 * 1024;
const GLOBAL_ROOT_TIMEOUT_MS = 3_000;
const PACKAGE_DIR_PATTERN =
	/^(.*@earendil-works[/\\]pi-coding-agent)(?:$|[/\\])/;
const BASE_VAR_PATTERN =
	/^(?:\$(?:\{basedir\}|basedir|\{PSScriptRoot\}|PSScriptRoot)|%(?:~dp0|dp0%))[/\\]?/i;
const TOKEN_PATTERN = /"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'\r\n]+)/g;
const ENV_ASSIGN_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ASCII_LETTER_PATTERN = /^[A-Za-z]$/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[/\\]/;
const PATH_SEP_PATTERN = /[/\\]+/;
/**
 * 支持的最低 Pi 版本：更早的版本没有内置的 codemode、MCP 扩展。
 * CI 用 mise run test-pi 在这个版本和最新版本上检查，修改时同步改 ci.yml。
 */
export const MIN_PI_VERSION = "0.99.0";

export interface LocalPi {
	/** Pi 的 npm 包目录。 */
	dir: string;
	version: string;
}

/**
 * 找到这台电脑上命令行里的 pi 对应的安装，返回 undefined 表示没有安装。
 * 优先使用 PI_BRIDGE_PI_PATH，其次按 PATH 顺序查找，最后回退查询 npm/pnpm 全局目录。
 */
export function findPi(): LocalPi | undefined {
	const custom = process.env.PI_BRIDGE_PI_PATH?.trim();
	if (custom) {
		const found = piAt(custom) ?? packageOf(custom);
		if (found) {
			return found;
		}
	}
	const names =
		process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) {
			continue;
		}
		for (const name of names) {
			const command = join(dir, name);
			if (!existsSync(command)) {
				continue;
			}
			const found = packageOf(command);
			if (found) {
				return found;
			}
		}
	}
	const agentDir =
		process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	for (const name of names) {
		const command = join(agentDir, "bin", name);
		if (!existsSync(command)) {
			continue;
		}
		const found = packageOf(command);
		if (found) {
			return found;
		}
	}
	return findPiInGlobalRoots();
}

/** 本机 Pi 不可用时的提示；可用时返回 undefined。 */
export function piProblem(
	pi: LocalPi | undefined,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (!pi) {
		const installCommand =
			platform === "win32"
				? 'powershell -c "irm https://pi.dev/install.ps1 | iex"'
				: "curl -fsSL https://pi.dev/install.sh | sh";
		return `这台电脑上没有找到 Pi。请先运行 ${installCommand} 安装 Pi`;
	}
	if (isNewer(MIN_PI_VERSION, pi.version)) {
		return `这台电脑上的 Pi 版本是 ${pi.version}，pi-bridge 需要 ${MIN_PI_VERSION} 或更高版本。运行 pi update 升级 Pi`;
	}
	return undefined;
}

/** 从本机 Pi 的安装目录加载它的 SDK，扩展因此和终端里的 pi 运行在同一版本上。 */
export async function loadPi(pi: LocalPi): Promise<PiSdk> {
	const bin = readPackage(pi.dir)?.bin;
	const entry = typeof bin === "string" ? bin : bin?.pi;
	if (!entry) {
		throw new Error("找不到 Pi 命令行入口，请重新安装 Pi");
	}
	const [sdk, core, ai] = await Promise.all([
		importPackage(pi.dir) as Promise<PiSdk["sdk"]>,
		importPackage(findDependency(pi.dir, CORE_PACKAGE)) as Promise<
			PiSdk["core"]
		>,
		importPackage(findDependency(pi.dir, AI_PACKAGE)) as Promise<PiSdk["ai"]>,
	]);
	return { sdk, core, ai, cliPath: join(pi.dir, entry) };
}

function findDependency(piDir: string, name: string): string {
	const searchPaths =
		createRequire(join(piDir, "package.json")).resolve.paths(name) ?? [];
	const dir = searchPaths
		.map((path) => join(path, name))
		.find((path) => readPackage(path)?.name === name);
	if (!dir) {
		throw new Error(`Pi 的安装不完整，找不到 ${name}。请重新安装 Pi`);
	}
	return dir;
}

function importPackage(dir: string): Promise<unknown> {
	const manifest = readPackage(dir);
	const entry = manifest?.exports?.["."]?.import ?? manifest?.main;
	return import(pathToFileURL(join(dir, entry ?? "dist/index.js")).href);
}

/**
 * 由 pi 命令找到 Pi 的包目录：
 * - npm 在 macOS、Linux 上安装的 pi 链接到包里的入口文件，向上找到包目录；
 * - npm 在 Windows 上安装的 pi.cmd 与 node_modules 在同一目录；
 * - 官方安装脚本安装的 pi 是 <agent 目录>/bin 下的启动脚本，当前版本在 install/current-version 中；
 * - pnpm 等包管理器生成的启动脚本中带有包路径。
 */
function packageOf(command: string): LocalPi | undefined {
	let real: string;
	try {
		real = realpathSync(command);
	} catch {
		return undefined;
	}
	for (let dir = dirname(real); dir !== dirname(dir); dir = dirname(dir)) {
		const found = piAt(dir);
		if (found) {
			return found;
		}
	}
	const bin = dirname(real);
	const npmWindows = piAt(join(bin, "node_modules", PACKAGE));
	if (npmWindows) {
		return npmWindows;
	}
	const install = join(dirname(bin), "install");
	try {
		const version = readFileSync(
			join(install, "current-version"),
			"utf8",
		).trim();
		const official = piAt(
			join(install, "releases", version, "node_modules", PACKAGE),
		);
		if (official) {
			return official;
		}
	} catch {
		// 不是官方安装脚本布局
	}
	return packageFromWrapper(real, bin);
}

function packageFromWrapper(
	filePath: string,
	scriptDir: string,
): LocalPi | undefined {
	let content: string;
	try {
		const stat = statSync(filePath);
		if (!stat.isFile() || stat.size > MAX_WRAPPER_BYTES) {
			return undefined;
		}
		const buffer = readFileSync(filePath);
		if (buffer.includes(0)) {
			return undefined;
		}
		content = buffer.toString("utf8");
	} catch {
		return undefined;
	}
	for (const dir of parseWrapperPackageDirs(content, scriptDir)) {
		const found = piAt(dir);
		if (found) {
			return found;
		}
	}
	return undefined;
}

/** 从 pnpm 等包管理器生成的启动脚本中提取可能的 Pi 包目录。 */
export function parseWrapperPackageDirs(
	content: string,
	scriptDir: string,
): string[] {
	const dirs = new Set<string>();
	for (const match of content.matchAll(TOKEN_PATTERN)) {
		const token = match[1] ?? match[2] ?? match[3] ?? "";
		if (!token.includes("@earendil-works")) {
			continue;
		}
		for (const item of splitPathList(token)) {
			const dirMatch = PACKAGE_DIR_PATTERN.exec(item);
			const rawDir = dirMatch?.[1];
			if (!rawDir) {
				continue;
			}
			const resolved = resolveWrapperDir(rawDir, scriptDir);
			if (resolved) {
				dirs.add(resolved);
			}
		}
	}
	return [...dirs];
}

function splitPathList(token: string): string[] {
	const value = token.replace(ENV_ASSIGN_PATTERN, "");
	const items: string[] = [];
	for (const part of value.split(";")) {
		// 按 : 拆分（如 POSIX NODE_PATH），但保留 Windows 盘符前缀（如 C:\）
		let start = 0;
		for (let i = 0; i < part.length; i++) {
			if (part[i] !== ":") {
				continue;
			}
			const isDrive =
				i - start === 1 &&
				ASCII_LETTER_PATTERN.test(part[start] ?? "") &&
				(part[i + 1] === "\\" || part[i + 1] === "/");
			if (!isDrive) {
				items.push(part.slice(start, i));
				start = i + 1;
			}
		}
		items.push(part.slice(start));
	}
	return items;
}

function resolveWrapperDir(
	rawDir: string,
	scriptDir: string,
): string | undefined {
	const baseMatch = BASE_VAR_PATTERN.exec(rawDir);
	if (baseMatch) {
		const rest = rawDir.slice(baseMatch[0].length);
		const parts = rest.split(PATH_SEP_PATTERN).filter(Boolean);
		return resolve(scriptDir, ...parts);
	}
	if (WINDOWS_DRIVE_PATTERN.test(rawDir)) {
		return process.platform === "win32" ? resolve(rawDir) : rawDir;
	}
	if (rawDir.startsWith("/") || rawDir.startsWith("\\")) {
		return resolve(rawDir);
	}
	// 跳过未知的 shell/cmd 变量（如 $CUSTOM_DIR/... 或 %CUSTOM%...）
	if (rawDir.startsWith("$") || rawDir.startsWith("%")) {
		return undefined;
	}
	const parts = rawDir.split(PATH_SEP_PATTERN).filter(Boolean);
	return resolve(scriptDir, ...parts);
}

function findPiInGlobalRoots(): LocalPi | undefined {
	for (const manager of ["npm", "pnpm"]) {
		let root: string;
		try {
			root = execFileSync(manager, ["root", "-g"], {
				encoding: "utf8",
				timeout: GLOBAL_ROOT_TIMEOUT_MS,
				stdio: ["ignore", "pipe", "ignore"],
				// Windows 上 npm / pnpm 通常是 .cmd 脚本，需要通过 shell 运行
				shell: process.platform === "win32",
			}).trim();
		} catch {
			continue;
		}
		if (!root) {
			continue;
		}
		const found = piAt(join(root, PACKAGE));
		if (found) {
			return found;
		}
	}
	return undefined;
}

function piAt(dir: string): LocalPi | undefined {
	const manifest = readPackage(dir);
	if (manifest?.name !== PACKAGE) {
		return undefined;
	}
	try {
		return { dir: realpathSync(dir), version: manifest.version };
	} catch {
		return { dir, version: manifest.version };
	}
}

interface Manifest {
	name?: string;
	version: string;
	bin?: string | { pi?: string };
	main?: string;
	exports?: { "."?: { import?: string } };
}

function readPackage(dir: string): Manifest | undefined {
	try {
		return JSON.parse(
			readFileSync(join(dir, "package.json"), "utf8"),
		) as Manifest;
	} catch {
		return undefined;
	}
}

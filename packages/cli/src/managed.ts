/**
 * ~/.pi-bridge/prefix 里的安装归当前用户所有，更新它不需要管理员权限。
 * 后台服务和更新都只使用这一份；npm 全局安装的那份只作为入口，运行时转交给它。
 */
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { DATA_DIR } from "./config.ts";
import { canSelfUpdate, isNewer } from "./update.ts";

/** 当前运行的入口文件：从源码运行时是 main.ts，安装后是打包好的 main.js。 */
const MAIN = realpathSync(process.argv[1] ?? "");

/** 用户目录里那份安装的入口文件，位置由 npm install -g --prefix 决定。 */
export function managedMain(dataDir = DATA_DIR): string {
	return join(
		dataDir,
		"prefix",
		...(process.platform === "win32" ? [] : ["lib"]),
		"node_modules",
		...pkg.name.split("/"),
		"main.js",
	);
}

/**
 * 当前进程应转交给的入口文件；从源码运行、自己就是用户目录里那份，或那份比自己旧时返回 undefined。
 * 那份更旧说明用户刚用 npm 装了新版，此时以新版为准。
 */
export function handoffTarget(
	main = MAIN,
	version = pkg.version,
	dataDir = DATA_DIR,
): string | undefined {
	const target = managedMain(dataDir);
	if (
		!canSelfUpdate(main) ||
		!existsSync(target) ||
		realpathSync(target) === main
	) {
		return undefined;
	}
	const installed = JSON.parse(
		readFileSync(join(dirname(target), "package.json"), "utf8"),
	) as { version: string };
	return isNewer(version, installed.version) ? undefined : target;
}

/**
 * 返回后台服务应运行的入口文件。不在用户目录里时，先把自己复制过去；
 * 安装包没有依赖和子目录，复制其中的文件即可，不需要联网。从源码运行时直接使用源码。
 */
export function ensureManagedMain(main = MAIN, dataDir = DATA_DIR): string {
	const target = managedMain(dataDir);
	if (
		!canSelfUpdate(main) ||
		(existsSync(target) && realpathSync(target) === main)
	) {
		return main;
	}
	const from = dirname(main);
	const to = dirname(target);
	mkdirSync(to, { recursive: true });
	// 不用 cpSync：部分 Node 版本在 Windows 上复制含中文的路径会出错
	for (const file of readdirSync(from)) {
		copyFileSync(join(from, file), join(to, file));
	}
	return target;
}

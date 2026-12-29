#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { Bridge, log } from "./bridge.ts";
import {
	accountUrl,
	type Config,
	checkDeviceName,
	connectorHint,
	defaultDeviceName,
	loadConfig,
	newDeviceId,
	SERVICE_ENV_JSON,
	SERVICE_LOG_ENV,
	saveConfig,
} from "./config.ts";
import { connect, fetchDevices, setAutoUpdate } from "./connection.ts";
import { handoffTarget, managedMain } from "./managed.ts";
import { findPi, loadPi, piProblem } from "./pi.ts";
import {
	installService,
	restartCurrentService,
	serviceInstalled,
	serviceInstallHint,
	serviceLogHint,
	uninstallService,
} from "./service.ts";
import {
	canSelfUpdate,
	createAutoUpdater,
	installVersion,
	installVersionAsync,
	isNewer,
	latestVersion,
} from "./update.ts";

const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const PI_CHECK_INTERVAL_MS = 60 * 1000;

const HELP = `pi-bridge ${pkg.version}
让网页版 AI 调用这台电脑上的 Pi。

用法：
  pi-bridge login <服务地址> <密钥>   登录 pi-bridge 服务
  pi-bridge start                     在前台运行
  pi-bridge service install           开机后自动在后台运行
  pi-bridge service uninstall         取消开机自动运行
  pi-bridge status                    查看连接状态
  pi-bridge rename <电脑名称>         修改电脑名称
  pi-bridge update                    更新到最新版本
  pi-bridge auto-update on|off        开启或关闭自动更新

选项：
  --name <电脑名称>   登录时指定电脑名称，不指定时第一次登录会询问
  -h, --help          显示帮助
  -v, --version       显示版本
`;

const target = handoffTarget();

const { values, positionals } = parseArgs({
	// 转交时参数由目标版本解析，这里的版本可能不认识新参数
	args: target ? [] : process.argv.slice(2),
	allowPositionals: true,
	options: {
		name: { type: "string" },
		service: { type: "boolean" },
		help: { type: "boolean", short: "h" },
		version: { type: "boolean", short: "v" },
	},
});

if (target) {
	// 在同一进程内加载，信号和退出码无需转发
	process.argv[1] = target;
	await import(pathToFileURL(target).href);
} else {
	await run();
}

async function run(): Promise<void> {
	try {
		await main(positionals);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (
			(values.service && process.platform !== "linux") ||
			process.env[SERVICE_LOG_ENV] === "1"
		) {
			process.env[SERVICE_LOG_ENV] = "1";
			log(message);
		} else {
			console.error(message);
		}
		process.exitCode = 1;
	}
}

async function main([command, ...args]: string[]): Promise<void> {
	if (values.version) {
		console.log(pkg.version);
		return;
	}
	if (values.help || command === undefined) {
		console.log(HELP);
		return;
	}
	switch (command) {
		case "login":
			return login(args);
		case "start":
			return start();
		case "service":
			return service(args[0]);
		case "status":
			return status();
		case "rename":
			return rename(args);
		case "update":
			return update();
		case "auto-update":
			return autoUpdate(args);
		default:
			throw new Error(
				`未知命令：${command}。运行 pi-bridge --help 查看可用命令`,
			);
	}
}

async function login([server, token]: string[]): Promise<void> {
	if (!server || !token) {
		throw new Error("用法：pi-bridge login <服务地址> <密钥>");
	}
	let url: URL;
	try {
		url = new URL(server);
	} catch {
		throw new Error(`服务地址无效：${server}`);
	}
	const normalized = url.origin + url.pathname.replace(/\/+$/, "");
	const devices = await fetchDevices({ server: normalized, token });
	if (devices === undefined) {
		throw new Error(`无法连接到 ${normalized}，请检查服务地址和网络`);
	}
	if (devices === 401) {
		throw new Error("密钥无效、已被吊销或用户已被禁用");
	}
	if (devices === 403) {
		throw new Error(
			`这个密钥不能用来连接电脑。请在 ${accountUrl(normalized)} 添加电脑，用生成的命令登录`,
		);
	}
	if (!Array.isArray(devices)) {
		throw new Error("服务地址不正确或服务暂时不可用，请检查服务地址后重试");
	}

	const previous = loadConfig();
	const deviceId = previous?.deviceId ?? newDeviceId();
	const name =
		values.name ??
		(previous ? previous.deviceName : await askDeviceName(defaultDeviceName()));
	const config: Config = {
		server: normalized,
		token,
		deviceId,
		deviceName: checkDeviceName(name, deviceId, devices),
	};
	saveConfig(config);
	console.log(`已登录 ${normalized}，电脑名称：${config.deviceName}`);

	if (serviceInstalled()) {
		installService();
		console.log("后台服务已按新设置重启");
	} else {
		console.log(
			"运行 pi-bridge start 开始使用，或运行 pi-bridge service install 开机后自动在后台运行",
		);
	}
	console.log(`\n${connectorHint(config)}`);
}

/** 在终端中询问电脑名称，直接回车使用默认名称；不在终端中运行时直接使用默认名称。 */
async function askDeviceName(fallback: string): Promise<string> {
	if (!process.stdin.isTTY) {
		return fallback;
	}
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await rl.question(`电脑名称（直接回车使用 ${fallback}）：`);
	rl.close();
	return answer.trim() || fallback;
}

async function rename([name]: string[]): Promise<void> {
	if (!name) {
		throw new Error("用法：pi-bridge rename <电脑名称>");
	}
	const config = requireConfig();
	const devices = await fetchDevices(config);
	if (devices === 401) {
		throw new Error("密钥无效或用户已被禁用");
	}
	if (!Array.isArray(devices)) {
		throw new Error("无法连接到服务，请检查网络后重试");
	}
	config.deviceName = checkDeviceName(name, config.deviceId, devices);
	saveConfig(config);
	console.log(`电脑名称已改为 ${config.deviceName}`);

	if (serviceInstalled()) {
		installService();
		console.log("后台服务已重启，新名称已生效");
	} else if (devices.find((d) => d.id === config.deviceId)?.online) {
		console.log("重新运行 pi-bridge start 后生效");
	}
}

async function start(): Promise<void> {
	const isService = Boolean(
		values.service || process.env[SERVICE_LOG_ENV] === "1",
	);
	if (values.service) {
		if (process.platform !== "linux") {
			process.env[SERVICE_LOG_ENV] = "1";
		}
		loadServiceEnv();
		if (process.platform !== "linux") {
			process.env[SERVICE_LOG_ENV] = "1";
		}
	}
	const config = requireConfig();
	const pi = findPi();
	const problem = piProblem(pi);
	if (problem || !pi) {
		// 后台服务以失败退出后会被系统重新启动，安装或升级 Pi 后自动恢复
		log(problem ?? "");
		process.exitCode = 1;
		return;
	}
	const bridge = new Bridge(config.deviceId, await loadPi(pi));
	log(`使用 Pi ${pi.version}`);
	let stopping = false;
	let disconnect: (() => void) | undefined;
	let updateTimer: ReturnType<typeof setInterval> | undefined;
	let piTimer: ReturnType<typeof setInterval> | undefined;
	const shutdownRuntime = async (): Promise<boolean> => {
		if (stopping) {
			return false;
		}
		stopping = true;
		updater.stop();
		disconnect?.();
		clearInterval(updateTimer);
		clearInterval(piTimer);
		await bridge.shutdown();
		return true;
	};
	const updater = createAutoUpdater({
		currentVersion: pkg.version,
		canAutoUpdate: isService && canSelfUpdate(),
		getLatestVersion: latestVersion,
		isAutoUpdateEnabled: async () => {
			const devices = await fetchDevices(config);
			if (!Array.isArray(devices)) {
				return undefined;
			}
			return Boolean(
				devices.find((d) => d.id === config.deviceId)?.autoUpdateEnabled,
			);
		},
		install: installVersionAsync,
		isBusy: () => bridge.hasPendingWork(),
		restart: async () => {
			if (!(await shutdownRuntime())) {
				return;
			}
			process.removeAllListeners("SIGINT");
			process.removeAllListeners("SIGTERM");
			if (process.platform !== "win32") {
				process.removeAllListeners("SIGHUP");
			}
			process.on("SIGTERM", () => process.exit(0));
			await restartCurrentService();
		},
		log,
	});
	bridge.onIdle = () => updater.onIdle();
	const stop = async () => {
		if (await shutdownRuntime()) {
			process.exit(0);
		}
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	if (process.platform !== "win32") {
		process.on("SIGHUP", stop);
	}
	disconnect = connect(config, bridge, stop, {
		onAutoUpdate: (enabled) => {
			void updater.onRemoteToggle(enabled);
		},
	});
	void updater.check();
	updateTimer = setInterval(() => {
		void updater.check();
	}, UPDATE_CHECK_INTERVAL_MS);

	// 已加载的 Pi 无法在进程内更换，升级后需要重启才能用上新版本
	let knownPiVersion = pi.version;
	piTimer = setInterval(() => {
		const current = findPi();
		if (!current || current.version === knownPiVersion || piProblem(current)) {
			return;
		}
		knownPiVersion = current.version;
		if (isService) {
			log(`Pi 已更新到 ${current.version}，空闲时会自动重启后台服务`);
			updater.restartWhenIdle();
		} else {
			log(`Pi 已更新到 ${current.version}，重新运行 pi-bridge start 后生效`);
		}
	}, PI_CHECK_INTERVAL_MS);
}

/** 加载后台服务保存的环境变量（用于 Windows 计划任务）。 */
function loadServiceEnv(): void {
	if (!existsSync(SERVICE_ENV_JSON)) {
		return;
	}
	try {
		const raw: unknown = JSON.parse(readFileSync(SERVICE_ENV_JSON, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			log(`无法读取后台服务环境变量：${SERVICE_ENV_JSON} 格式无效`);
			return;
		}
		for (const [key, value] of Object.entries(raw)) {
			if (typeof value === "string") {
				process.env[key] = value;
			}
		}
	} catch (error) {
		log(
			`读取后台服务环境变量失败：${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function autoUpdate([state]: string[]): Promise<void> {
	if (state !== "on" && state !== "off") {
		throw new Error("用法：pi-bridge auto-update on | off");
	}
	const config = requireConfig();
	const enabled = state === "on";
	const result = await setAutoUpdate(config, enabled);
	if (result === undefined) {
		throw new Error("无法连接到服务，请检查网络后重试");
	}
	if (result === 401) {
		throw new Error("密钥无效、已被吊销或用户已被禁用");
	}
	if (result === 403) {
		throw new Error("这个密钥不能用来连接电脑，请在账号页添加电脑后重新登录");
	}
	if (result === 404) {
		throw new Error("服务端版本过旧，不支持自动更新，请先更新服务端");
	}
	if (result !== true) {
		throw new Error("服务暂时不可用，请稍后重试");
	}
	console.log(enabled ? "已开启自动更新" : "已关闭自动更新");
	if (enabled && !serviceInstalled()) {
		console.log(
			"运行 pi-bridge service install 开启后台运行后，自动更新才会生效",
		);
	}
}

async function update(): Promise<void> {
	const latest = await latestVersion();
	if (!latest) {
		throw new Error("无法查询最新版本，请检查网络后重试");
	}
	if (!isNewer(latest, pkg.version)) {
		console.log(`已是最新版本 ${pkg.version}`);
		return;
	}
	console.log(`正在从 ${pkg.version} 更新到 ${latest}`);
	installVersion(latest);
	console.log(`已更新到 ${latest}`);
	if (serviceInstalled()) {
		// 由新版本重写服务配置，启动参数才与新版本一致
		try {
			execFileSync(process.execPath, [managedMain(), "service", "install"], {
				stdio: ["ignore", "ignore", "inherit"],
			});
		} catch {
			throw new Error(
				"重启后台服务失败，请根据上面的提示处理后运行 pi-bridge service install",
			);
		}
		console.log("后台服务已重启");
	}
}

function service(action: string | undefined): void {
	if (action === "install") {
		requireConfig();
		const problem = piProblem(findPi());
		if (problem) {
			throw new Error(problem);
		}
		installService();
		const logs = serviceLogHint();
		const hint = serviceInstallHint();
		console.log("已设置为开机后自动在后台运行，现在已经启动");
		if (logs) {
			console.log(`查看运行日志：${logs}`);
		}
		if (hint) {
			console.log(hint);
		}
	} else if (action === "uninstall") {
		uninstallService();
		console.log("已取消开机自动运行，后台进程已停止");
	} else {
		throw new Error("用法：pi-bridge service install | uninstall");
	}
}

async function status(): Promise<void> {
	const config = requireConfig();
	const [devices, latest] = await Promise.all([
		fetchDevices(config),
		latestVersion(),
	]);
	const connection = connectionText(devices, config.deviceId);
	const pi = findPi();
	const version =
		latest && isNewer(latest, pkg.version)
			? `${pkg.version}（可更新到 ${latest}，运行 pi-bridge update）`
			: pkg.version;
	const autoUpdateStatus = !Array.isArray(devices)
		? "未知"
		: devices.find((d) => d.id === config.deviceId)?.autoUpdateEnabled
			? "已开启"
			: "未开启";
	console.log(`版本：${version}
Pi：${piProblem(pi) ?? pi?.version}
服务地址：${config.server}
电脑名称：${config.deviceName}
连接状态：${connection}
开机自动运行：${serviceInstalled() ? "已开启" : "未开启"}
自动更新：${autoUpdateStatus}

${connectorHint(config)}`);
}

function requireConfig(): Config {
	const config = loadConfig();
	if (!config) {
		throw new Error("尚未登录。先运行 pi-bridge login <服务地址> <密钥>");
	}
	return config;
}

function connectionText(
	devices: Awaited<ReturnType<typeof fetchDevices>>,
	deviceId: string,
): string {
	if (devices === undefined) {
		return "无法连接到服务";
	}
	if (devices === 401) {
		return "密钥无效、已被吊销或用户已被禁用";
	}
	if (devices === 403) {
		return "这个密钥不能用来连接电脑，请在账号页添加电脑后重新登录";
	}
	if (!Array.isArray(devices)) {
		return "服务暂时不可用";
	}
	return devices.find((d) => d.id === deviceId)?.online ? "在线" : "离线";
}

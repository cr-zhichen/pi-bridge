import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import {
	DATA_DIR,
	SERVICE_ENV_FILE,
	SERVICE_ENV_JSON,
	SERVICE_LOG,
	SERVICE_LOG_ENV,
} from "./config.ts";

const NAME = "pi-bridge";
const LABEL = "dev.pi-bridge";
const SERVICE_STDERR_LOG = join(DATA_DIR, "service-err.log");
/** 当前运行的入口文件：从源码运行时是 main.ts，安装后是打包好的 main.js。 */
const MAIN = realpathSync(process.argv[1] ?? "");

/**
 * 开机后自动运行 pi-bridge start。
 * 使用安装时的 Node 路径和环境变量，后台运行的命令能找到和终端里一样的工具和配置。
 */
export function installService(): void {
	mkdirSync(DATA_DIR, { recursive: true });
	switch (process.platform) {
		case "darwin": {
			const plist = launchdPlistPath();
			uninstallLaunchd();
			mkdirSync(dirname(plist), { recursive: true });
			writeFileSync(SERVICE_STDERR_LOG, "", { flag: "a", mode: 0o600 });
			chmodSync(SERVICE_STDERR_LOG, 0o600);
			writeFileSync(plist, launchdPlist(), { mode: 0o600 });
			chmodSync(plist, 0o600);
			execFileSync("launchctl", ["bootstrap", launchdDomain(), plist]);
			return;
		}
		case "linux": {
			const unit = systemdUnitPath();
			writeFileSync(SERVICE_ENV_FILE, formatSystemdEnv(serviceEnvironment()), {
				mode: 0o600,
			});
			chmodSync(SERVICE_ENV_FILE, 0o600);
			mkdirSync(dirname(unit), { recursive: true });
			writeFileSync(unit, systemdUnit());
			execFileSync("systemctl", ["--user", "daemon-reload"]);
			execFileSync("systemctl", ["--user", "enable", `${NAME}.service`]);
			execFileSync("systemctl", ["--user", "restart", `${NAME}.service`]);
			return;
		}
		case "win32": {
			writeFileSync(
				SERVICE_ENV_JSON,
				`${JSON.stringify(serviceEnvironment(), null, "\t")}\n`,
				{ mode: 0o600 },
			);
			const file = join(tmpdir(), `${NAME}-task.xml`);
			// schtasks 只接受带字节序标记的 UTF-16 任务定义
			writeFileSync(
				file,
				Buffer.concat([
					Buffer.from([0xff, 0xfe]),
					Buffer.from(windowsTask(), "utf16le"),
				]),
			);
			endWindowsTask();
			try {
				execFileSync("schtasks", ["/Create", "/F", "/TN", NAME, "/XML", file]);
			} finally {
				rmSync(file, { force: true });
			}
			execFileSync("schtasks", ["/Run", "/TN", NAME]);
			return;
		}
		default:
			throw new Error(`暂不支持在 ${process.platform} 上开机自动运行`);
	}
}

export interface RestartServiceOptions {
	platform?: NodeJS.Platform;
	installed?: boolean;
	exec?: (
		file: string,
		args: readonly string[],
		options?: { stdio?: "ignore"; encoding?: "utf8" },
	) => unknown;
	domain?: string;
	plistPath?: string;
	waitPollMs?: number;
	waitMaxAttempts?: number;
	sleep?: (ms: number) => void;
}

const WIN_STOP_POLL_MS = 150;
const WIN_STOP_MAX_ATTEMPTS = 20;

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 判断 schtasks CSV 输出中任务是否仍处于运行状态（兼容中英文 Windows）。 */
export function isWindowsTaskRunningOutput(output: string): boolean {
	return /"(?:Running|正在运行)"/i.test(output);
}

/** 重启已安装的后台服务，不改写已保存的启动配置与环境变量。 */
export function restartService(options: RestartServiceOptions = {}): void {
	const platform = options.platform ?? process.platform;
	const installed = options.installed ?? serviceInstalled();
	if (!installed) {
		throw new Error("尚未开启开机自动运行，请先运行 pi-bridge service install");
	}
	const run =
		options.exec ??
		((file, args, execOptions) => execFileSync(file, args, execOptions));
	switch (platform) {
		case "darwin": {
			const domain = options.domain ?? launchdDomain();
			const plist = options.plistPath ?? launchdPlistPath();
			try {
				run("launchctl", ["bootout", `${domain}/${LABEL}`], {
					stdio: "ignore",
				});
			} catch {
				// 服务当前未加载，直接重新 bootstrap
			}
			run("launchctl", ["bootstrap", domain, plist]);
			return;
		}
		case "linux":
			run("systemctl", ["--user", "restart", `${NAME}.service`]);
			return;
		case "win32": {
			try {
				run("schtasks", ["/End", "/TN", NAME], { stdio: "ignore" });
			} catch {
				// 任务当前未在运行
			}
			// 计划任务配置了 IgnoreNew，需等旧实例退出后再 /Run，避免被静默忽略
			const pollMs = options.waitPollMs ?? WIN_STOP_POLL_MS;
			const maxAttempts = options.waitMaxAttempts ?? WIN_STOP_MAX_ATTEMPTS;
			const wait = options.sleep ?? sleepSync;
			for (let i = 0; i < maxAttempts; i++) {
				let status = "";
				try {
					const raw = run(
						"schtasks",
						["/Query", "/TN", NAME, "/FO", "CSV", "/NH"],
						{ encoding: "utf8" },
					);
					status = typeof raw === "string" ? raw : "";
				} catch {
					break;
				}
				if (!isWindowsTaskRunningOutput(status)) {
					break;
				}
				wait(pollMs);
			}
			run("schtasks", ["/Run", "/TN", NAME]);
			return;
		}
		default:
			throw new Error(`暂不支持在 ${platform} 上重启后台服务`);
	}
}

export function uninstallService(): void {
	switch (process.platform) {
		case "darwin":
			uninstallLaunchd();
			rmSync(launchdPlistPath(), { force: true });
			return;
		case "linux":
			if (existsSync(systemdUnitPath())) {
				execFileSync("systemctl", [
					"--user",
					"disable",
					"--now",
					`${NAME}.service`,
				]);
				rmSync(systemdUnitPath());
				execFileSync("systemctl", ["--user", "daemon-reload"]);
			}
			rmSync(SERVICE_ENV_FILE, { force: true });
			return;
		case "win32":
			if (serviceInstalled()) {
				endWindowsTask();
				execFileSync("schtasks", ["/Delete", "/F", "/TN", NAME]);
			}
			rmSync(SERVICE_ENV_JSON, { force: true });
			return;
	}
}

export function serviceInstalled(): boolean {
	switch (process.platform) {
		case "darwin":
			return existsSync(launchdPlistPath());
		case "linux":
			return existsSync(systemdUnitPath());
		case "win32":
			try {
				execFileSync("schtasks", ["/Query", "/TN", NAME], { stdio: "ignore" });
				return true;
			} catch {
				return false;
			}
		default:
			return false;
	}
}

export function serviceLogHint(): string | undefined {
	switch (process.platform) {
		case "darwin":
		case "win32":
			return SERVICE_LOG;
		case "linux":
			return `journalctl --user -u ${NAME}`;
		default:
			return undefined;
	}
}

export function serviceInstallHint(): string | undefined {
	if (process.platform !== "linux") {
		return undefined;
	}
	const username = userInfo().username;
	try {
		const linger = execFileSync(
			"loginctl",
			["show-user", username, "-p", "Linger", "--value"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		).trim();
		if (linger === "no") {
			return `当前用户未开启后台常驻，退出 SSH 或未登录时服务会停止。如需持续运行，请执行：loginctl enable-linger ${username}`;
		}
	} catch {
		// loginctl 不可用或当前环境不支持 linger 查询
	}
	return undefined;
}

/** 收集安装后台服务时要保留的环境变量。 */
export function serviceEnvironment(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (
			typeof value !== "string" ||
			!isValidEnvKey(key) ||
			value.includes("\0")
		) {
			continue;
		}
		result[key] = value;
	}
	if (platform === "darwin" && !result.LANG && !result.LC_ALL) {
		result.LANG = "en_US.UTF-8";
	}
	if (platform === "darwin" || platform === "win32") {
		result[SERVICE_LOG_ENV] = "1";
	} else {
		delete result[SERVICE_LOG_ENV];
	}
	return result;
}

function isValidEnvKey(key: string): boolean {
	return (
		key.length > 0 &&
		!key.includes("=") &&
		!key.includes("\0") &&
		!key.includes("\n") &&
		!key.includes("\r")
	);
}

function launchdPlistPath(): string {
	return join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
}

function launchdDomain(): string {
	return `gui/${userInfo().uid}`;
}

function uninstallLaunchd(): void {
	try {
		execFileSync("launchctl", ["bootout", `${launchdDomain()}/${LABEL}`], {
			stdio: "ignore",
		});
	} catch {
		// 服务未加载
	}
}

export function launchdPlist(
	env = serviceEnvironment(),
	execPath = process.execPath,
	mainPath = MAIN,
): string {
	const args = [execPath, mainPath, "start"]
		.map((arg) => `\t\t<string>${escapeXml(arg)}</string>`)
		.join("\n");
	const envEntries = Object.entries(env)
		.map(
			([key, value]) =>
				`\t\t<key>${escapeXml(key)}</key>\n\t\t<string>${escapeXml(value)}</string>`,
		)
		.join("\n");
	const envBlock = envEntries
		? `\t<dict>\n${envEntries}\n\t</dict>`
		: "\t<dict/>";
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${args}
	</array>
	<key>EnvironmentVariables</key>
${envBlock}
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>StandardErrorPath</key>
	<string>${escapeXml(SERVICE_STDERR_LOG)}</string>
</dict>
</plist>
`;
}

function systemdUnitPath(): string {
	return join(homedir(), ".config", "systemd", "user", `${NAME}.service`);
}

export function formatSystemdEnv(env: Record<string, string>): string {
	const lines = Object.entries(env).map(
		([key, value]) => `${key}="${escapeSystemdEnvValue(value)}"`,
	);
	return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function escapeSystemdEnvValue(value: string): string {
	// systemd EnvironmentFile 在双引号内原生保留换行，只转义反斜杠和双引号
	return value
		.replaceAll("\\", "\\\\")
		.replaceAll('"', '\\"')
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n");
}

/** 用于 systemd ExecStart 双引号参数：转义 % specifier、反斜杠与双引号。 */
export function escapeSystemdArg(value: string): string {
	return value
		.replaceAll("%", "%%")
		.replaceAll("\\", "\\\\")
		.replaceAll('"', '\\"');
}

/** 用于 systemd EnvironmentFile 路径：只展开 % specifier，不反转义引号和反斜杠。 */
export function escapeSystemdPath(path: string): string {
	return path.replaceAll("%", "%%");
}

export function systemdUnit(
	execPath = process.execPath,
	mainPath = MAIN,
	envFile = SERVICE_ENV_FILE,
): string {
	return `[Unit]
Description=pi-bridge
After=network-online.target

[Service]
ExecStart="${escapeSystemdArg(execPath)}" "${escapeSystemdArg(mainPath)}" start
EnvironmentFile=${escapeSystemdPath(envFile)}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`;
}

function escapeXml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

/** 结束正在运行的计划任务；已在运行的任务不会被 /Run 重新启动。 */
function endWindowsTask(): void {
	try {
		execFileSync("schtasks", ["/End", "/TN", NAME], { stdio: "ignore" });
	} catch {
		// 任务不存在或未在运行
	}
}

/**
 * 当前用户登录后运行的计划任务，不需要管理员权限。
 * 通过 conhost --headless 启动 Node，运行时不显示控制台窗口；
 * 不限运行时长，使用电池时也照常运行（计划任务默认 72 小时后结束，且使用电池时不启动）。
 */
function windowsTask(): string {
	const sid = execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], {
		encoding: "utf8",
	})
		.trim()
		.split(",")
		.at(-1)
		?.replaceAll('"', "");
	const conhost = join(
		process.env.SystemRoot ?? "C:\\Windows",
		"System32",
		"conhost.exe",
	);
	const args = `--headless "${process.execPath}" "${MAIN}" start --service`;
	return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>pi-bridge</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>${sid}</UserId></LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec><Command>${escapeXml(conhost)}</Command><Arguments>${escapeXml(args)}</Arguments></Exec>
  </Actions>
</Task>
`;
}

import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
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
import { ensureManagedMain } from "./managed.ts";

const NAME = "pi-bridge";
const LABEL = "dev.pi-bridge";
const SERVICE_STDERR_LOG = join(DATA_DIR, "service-err.log");

/**
 * 开机后自动运行 pi-bridge start。
 * 使用安装时的 Node 路径和环境变量，后台运行的命令能找到和终端里一样的工具和配置。
 */
export function installService(): void {
	mkdirSync(DATA_DIR, { recursive: true });
	const mainPath = ensureManagedMain();
	switch (process.platform) {
		case "darwin": {
			const plist = launchdPlistPath();
			mkdirSync(dirname(plist), { recursive: true });
			writeFileSync(SERVICE_STDERR_LOG, "", { flag: "a", mode: 0o600 });
			chmodSync(SERVICE_STDERR_LOG, 0o600);
			writeFileSync(
				plist,
				launchdPlist(serviceEnvironment(), process.execPath, mainPath),
				{ mode: 0o600 },
			);
			chmodSync(plist, 0o600);
			reloadLaunchd(plist);
			return;
		}
		case "linux": {
			const unit = systemdUnitPath();
			writeFileSync(SERVICE_ENV_FILE, formatSystemdEnv(serviceEnvironment()), {
				mode: 0o600,
			});
			chmodSync(SERVICE_ENV_FILE, 0o600);
			mkdirSync(dirname(unit), { recursive: true });
			writeFileSync(unit, systemdUnit(process.execPath, mainPath));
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
					Buffer.from(windowsTask(mainPath), "utf16le"),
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

/**
 * 按新的 plist 重新加载服务。
 * 由后台服务里运行的命令调用时，停止服务会结束该命令所在的进程组；
 * 停止和启动放在独立的进程组里执行，服务才能重新启动。
 * bootout 不等旧进程退出就返回，此时启动会失败，所以先等服务卸载完。
 */
function reloadLaunchd(plist: string): void {
	// Node 的类型定义没有列出 spawnSync 的 detached，实际支持
	const options = { detached: true, stdio: "inherit" } as const;
	const { status } = spawnSync(
		"/bin/sh",
		[
			"-c",
			`launchctl bootout "$1/$2" 2>/dev/null
while launchctl print "$1/$2" >/dev/null 2>&1; do sleep 0.1; done
exec launchctl bootstrap "$1" "$3"`,
			"sh",
			launchdDomain(),
			LABEL,
			plist,
		],
		options,
	);
	if (status !== 0) {
		throw new Error("启动后台服务失败，请根据上面的提示处理后重试");
	}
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
	env: Record<string, string>,
	execPath: string,
	mainPath: string,
): string {
	const args = [execPath, mainPath, "start", "--service"]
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
	execPath: string,
	mainPath: string,
	envFile = SERVICE_ENV_FILE,
): string {
	return `[Unit]
Description=pi-bridge
After=network-online.target

[Service]
ExecStart="${escapeSystemdArg(execPath)}" "${escapeSystemdArg(mainPath)}" start --service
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
function windowsTask(mainPath: string): string {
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
	const args = `--headless "${process.execPath}" "${mainPath}" start --service`;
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

export type ServiceRestartPlan =
	| {
			mode: "signal";
			command: string;
			args: string[];
	  }
	| {
			mode: "detached-windows";
			command: string;
			args: string[];
			fallbackCommand: string;
			fallbackArgs: string[];
	  };

/** 计算后台服务进程内自重启命令，避免在当前进程内直接卸载或强杀自身导致无法重新拉起。 */
export function buildServiceRestartPlan(
	platform: NodeJS.Platform = process.platform,
	uid?: number,
): ServiceRestartPlan {
	switch (platform) {
		case "darwin":
			return {
				mode: "signal",
				command: "launchctl",
				args: ["kickstart", "-k", `gui/${uid ?? userInfo().uid}/${LABEL}`],
			};
		case "linux":
			return {
				mode: "signal",
				command: "systemctl",
				args: ["--user", "restart", "--no-block", `${NAME}.service`],
			};
		case "win32": {
			const restartCmd = `ping -n 2 127.0.0.1 >nul & schtasks /Run /TN ${NAME} >nul 2>&1 & ping -n 3 127.0.0.1 >nul & schtasks /Run /TN ${NAME} >nul 2>&1`;
			const psCommand = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /d /c "${restartCmd}"' } | Out-Null`;
			return {
				mode: "detached-windows",
				command: "powershell.exe",
				args: [
					"-NoProfile",
					"-NonInteractive",
					"-WindowStyle",
					"Hidden",
					"-Command",
					psCommand,
				],
				fallbackCommand: "cmd.exe",
				fallbackArgs: ["/d", "/c", restartCmd],
			};
		}
		default:
			throw new Error(`暂不支持在 ${platform} 上重启后台服务`);
	}
}

function execFileAsync(
	command: string,
	args: string[],
	options: { timeout: number; windowsHide?: boolean },
): Promise<void> {
	return new Promise((resolve, reject) => {
		execFile(command, args, options, (error) => {
			if (error) {
				reject(error);
			} else {
				resolve();
			}
		});
	});
}

/**
 * 供后台服务进程在完成资源释放后自重启。
 * 调用前应已断开连接、关闭会话，并确保 SIGTERM 可立即退出而不会被同步调用阻塞。
 */
export async function restartCurrentService(): Promise<void> {
	const plan = buildServiceRestartPlan();
	if (plan.mode === "signal") {
		try {
			await execFileAsync(plan.command, plan.args, { timeout: 10_000 });
		} catch {
			// 交由 launchd KeepAlive (SuccessfulExit: false) 或 systemd Restart=on-failure 兜底拉起
			process.exit(1);
		}
		// 正常情况下服务管理器已发出 SIGTERM；若极短时间内未收到则主动退出
		const timer = setTimeout(() => process.exit(0), 5_000);
		timer.unref();
		return;
	}
	try {
		await execFileAsync(plan.command, plan.args, {
			timeout: 5_000,
			windowsHide: true,
		});
	} catch {
		spawn(plan.fallbackCommand, plan.fallbackArgs, {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
		}).unref();
	}
	process.exit(0);
}

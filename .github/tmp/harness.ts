// 临时验证：后台服务运行的命令里重装服务，旧进程退出后服务应能重新启动
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { installService, uninstallService } from "../../packages/cli/src/service.ts";
const LOG = join(homedir(), "harness.log");
const note = (m: string) => appendFileSync(LOG, `${new Date().toISOString()} ${process.pid} ${m}\n`);
const mode = process.argv[2];
if (mode === "install") { try { installService(); note("install 完成"); } catch (e) { note(`install 失败 ${e}`); throw e; } }
else if (mode === "start") {
	const first = !existsSync(LOG) || !readFileSync(LOG, "utf8").includes("服务启动");
	note("服务启动");
	setInterval(() => {}, 1000);
	if (first) {
		const win = process.platform === "win32";
		const child = spawn(process.execPath, [import.meta.filename, "install"], { detached: !win, stdio: "ignore", windowsHide: true });
		process.on("SIGTERM", () => {
			note("收到 SIGTERM，结束命令的进程组");
			if (win) spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)]); else try { process.kill(-child.pid!, "SIGKILL"); } catch {}
			setTimeout(() => process.exit(0), 1500);
		});
	}
} else if (mode === "check") {
	installService(); note("外部安装完成");
	await new Promise((r) => setTimeout(r, 20000));
	const text = readFileSync(LOG, "utf8"); console.log(text);
	uninstallService();
	const starts = text.split("\n").filter((l) => l.includes("服务启动")).length;
	console.log(`启动次数 ${starts}`);
	if (starts < 2) process.exit(1);
}

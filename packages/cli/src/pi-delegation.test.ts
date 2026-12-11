import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runPiDelegation } from "./pi-delegation.ts";

function createTempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-delegation-test-"));
}

function writeFakeCli(dir: string, name: string, body: string): string {
	const file = join(dir, `${name}.mjs`);
	writeFileSync(
		file,
		`process.stdin.on("end", () => {\n${body}\n});\nprocess.stdin.resume();\n`,
	);
	return file;
}

function messageEndLine(options: {
	text?: string;
	stopReason?: string;
	provider?: string;
	model?: string;
	thinkingLevel?: string;
	errorMessage?: string;
}): string {
	return JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant",
			provider: options.provider ?? "anthropic",
			model: options.model ?? "claude-sonnet",
			thinkingLevel: options.thinkingLevel ?? "medium",
			stopReason: options.stopReason ?? "stop",
			...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
			content:
				options.text === undefined
					? []
					: [{ type: "text", text: options.text }],
		},
	});
}

test("stdout 混入非 JSON 日志但回复完整时仍返回成功与完整文本，并清理 running-pi.pid", async () => {
	const root = createTempDir();
	const sessionDir = join(root, "session");
	const progress: string[] = [];
	const toolEvent = JSON.stringify({
		type: "tool_execution_start",
		toolName: "read",
	});
	const replyEvent = messageEndLine({
		text: "完整回复内容",
		thinkingLevel: "high",
	});

	const cliPath = join(root, "mixed-stdout.mjs");
	writeFileSync(
		cliPath,
		`import { readFileSync } from "node:fs";
import { join } from "node:path";
process.stdin.on("end", () => {
	const dirIdx = process.argv.indexOf("--session-dir");
	const dir = process.argv[dirIdx + 1];
	const recordedPid = readFileSync(join(dir, "running-pi.pid"), "utf8");
	if (recordedPid !== String(process.pid)) {
		process.stderr.write("pid mismatch: " + recordedPid);
		process.exitCode = 1;
		return;
	}
	process.stdout.write("[extension] debug boot message\\n");
	process.stdout.write('{"noise":true}\\n');
	process.stdout.write(${JSON.stringify(`${toolEvent}\n`)});
	process.stdout.write(${JSON.stringify(`${replyEvent}\n`)});
});
process.stdin.resume();
`,
	);

	try {
		const result = await runPiDelegation(
			cliPath,
			{ id: randomUUID(), dir: sessionDir, cwd: root, file: undefined },
			{ task: "总结变更" },
			new AbortController().signal,
			(line) => progress.push(line),
		);

		assert.equal(result.isError, false);
		assert.equal(result.text, "完整回复内容");
		assert.deepEqual(result.modelSelection, {
			model: "anthropic/claude-sonnet",
			thinkingLevel: "high",
		});
		assert.deepEqual(progress, ["调用 read"]);
		assert.equal(existsSync(join(sessionDir, "running-pi.pid")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("仅有非 JSON stdout 且无有效回复时返回无法读取事件错误", async () => {
	const root = createTempDir();
	const sessionDir = join(root, "session");
	const cliPath = writeFakeCli(
		root,
		"non-json-only",
		`process.stdout.write("plain text warning\\n");
process.stdout.write('{"missingType":1}\\n');`,
	);

	try {
		const result = await runPiDelegation(
			cliPath,
			{ id: randomUUID(), dir: sessionDir, cwd: root, file: undefined },
			{ task: "检查状态" },
			new AbortController().signal,
			() => {},
		);

		assert.equal(result.isError, true);
		assert.equal(result.text, "Pi 返回了无法读取的事件。");
		assert.equal(existsSync(join(sessionDir, "running-pi.pid")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("非零退出码与 stopReason=length 返回 isError=true", async () => {
	const root = createTempDir();
	const stderrCli = writeFakeCli(
		root,
		"exit-stderr",
		`process.stderr.write("\\u001b[31m认证已失效\\u001b[0m\\n");
process.exitCode = 1;`,
	);
	const silentExitCli = writeFakeCli(
		root,
		"exit-code-only",
		"process.exitCode = 2;",
	);
	const lengthEvent = messageEndLine({
		text: "被截断的部分输出",
		stopReason: "length",
	});
	const lengthCli = writeFakeCli(
		root,
		"stop-length",
		`process.stdout.write(${JSON.stringify(`${lengthEvent}\n`)});`,
	);

	try {
		const stderrSession = join(root, "s-stderr");
		const stderrRes = await runPiDelegation(
			stderrCli,
			{ id: randomUUID(), dir: stderrSession, cwd: root, file: undefined },
			{ task: "执行" },
			new AbortController().signal,
			() => {},
		);
		assert.equal(stderrRes.isError, true);
		assert.equal(stderrRes.text, "认证已失效");
		assert.equal(existsSync(join(stderrSession, "running-pi.pid")), false);

		const codeRes = await runPiDelegation(
			silentExitCli,
			{
				id: randomUUID(),
				dir: join(root, "s-code"),
				cwd: root,
				file: undefined,
			},
			{ task: "执行" },
			new AbortController().signal,
			() => {},
		);
		assert.equal(codeRes.isError, true);
		assert.equal(codeRes.text, "Pi 进程异常退出（2）。");

		const lengthRes = await runPiDelegation(
			lengthCli,
			{
				id: randomUUID(),
				dir: join(root, "s-length"),
				cwd: root,
				file: undefined,
			},
			{ task: "执行" },
			new AbortController().signal,
			() => {},
		);
		assert.equal(lengthRes.isError, true);
		assert.equal(
			lengthRes.text,
			"Pi 输出达到长度上限，结果可能不完整。\n\n被截断的部分输出",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("running-pi.pid：不存在的旧 PID 与 EPERM 均放行，运行中的 PID 阻塞新委派", async () => {
	const root = createTempDir();
	const okEvent = messageEndLine({ text: "ok" });
	const okCli = writeFakeCli(
		root,
		"ok",
		`process.stdout.write(${JSON.stringify(`${okEvent}\n`)});`,
	);

	try {
		// 1. 不存在的残留 PID 不阻塞新委派，并在结束后清理 pid 文件
		const exited = spawnSync(process.execPath, ["-e", ""]);
		assert.ok(exited.pid);
		const staleDir = join(root, "stale");
		mkdirSync(staleDir, { recursive: true });
		const stalePidFile = join(staleDir, "running-pi.pid");
		writeFileSync(stalePidFile, String(exited.pid));

		const staleRes = await runPiDelegation(
			okCli,
			{ id: randomUUID(), dir: staleDir, cwd: root, file: undefined },
			{ task: "续接" },
			new AbortController().signal,
			() => {},
		);
		assert.equal(staleRes.isError, false);
		assert.equal(staleRes.text, "ok");
		assert.equal(existsSync(stalePidFile), false);

		// 2. 运行中的 PID（当前进程）阻止新委派并保留原 pid 文件
		const activeDir = join(root, "active");
		mkdirSync(activeDir, { recursive: true });
		const activePidFile = join(activeDir, "running-pi.pid");
		writeFileSync(activePidFile, String(process.pid));

		await assert.rejects(
			runPiDelegation(
				okCli,
				{ id: randomUUID(), dir: activeDir, cwd: root, file: undefined },
				{ task: "并发续接" },
				new AbortController().signal,
				() => {},
			),
			/上一轮委派的 Pi 进程仍在运行/,
		);
		assert.equal(readFileSync(activePidFile, "utf8"), String(process.pid));

		// 3. process.kill(pid, 0) 报 EPERM 时视为非本用户的旧 PID，允许新委派
		const epermDir = join(root, "eperm");
		mkdirSync(epermDir, { recursive: true });
		const epermPidFile = join(epermDir, "running-pi.pid");
		const fakeOtherUserPid = 987654;
		writeFileSync(epermPidFile, String(fakeOtherUserPid));

		const rawKill = process.kill;
		let epermChecked = false;
		process.kill = ((pid: number, signal?: string | number) => {
			if (pid === fakeOtherUserPid && signal === 0) {
				epermChecked = true;
				const err: NodeJS.ErrnoException = new Error("operation not permitted");
				err.code = "EPERM";
				throw err;
			}
			return rawKill.call(process, pid, signal);
		}) as typeof process.kill;

		try {
			const epermRes = await runPiDelegation(
				okCli,
				{ id: randomUUID(), dir: epermDir, cwd: root, file: undefined },
				{ task: "EPERM 后续接" },
				new AbortController().signal,
				() => {},
			);
			assert.equal(epermChecked, true);
			assert.equal(epermRes.isError, false);
			assert.equal(epermRes.text, "ok");
			assert.equal(existsSync(epermPidFile), false);
		} finally {
			process.kill = rawKill;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

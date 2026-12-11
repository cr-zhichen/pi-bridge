import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import {
	EmailChallenges,
	emailProof,
	newEmailCode,
} from "../src/email-challenges.ts";
import { CLOSE_REVOKED, type DeviceInfo } from "../src/protocol.ts";
import {
	adminFetch,
	apiFetch,
	callMcpTool,
	connectDevice,
	connectDeviceRaw,
	createActiveUser,
	createKey,
	createUser,
	loginUser,
	mcpText,
	ORIGIN,
	startTestServer,
	type TestServer,
} from "./helpers.ts";

/** 用 Node 24 内置 node:sqlite 封装极简 SqlStorage 适配器，供 EmailChallenges 单元测试使用。 */
function createSqliteStorage(db: DatabaseSync): SqlStorage {
	return {
		exec<T extends Record<string, unknown>>(
			query: string,
			...bindings: unknown[]
		) {
			const stmt = db.prepare(query);
			const params = bindings as SQLInputValue[];
			let rows: T[];
			if (stmt.columns().length > 0) {
				rows = stmt.all(...params) as T[];
			} else {
				stmt.run(...params);
				rows = [];
			}
			return {
				toArray: () => rows,
				one: () => {
					const first = rows[0];
					if (first === undefined) {
						throw new Error("Expected at least one row");
					}
					return first;
				},
			};
		},
	} as unknown as SqlStorage;
}

interface AdminUsersResponse {
	users: Array<{
		id: string;
		username: string | null;
		email: string | null;
		disabled: boolean;
		keyCount: number;
		devices: DeviceInfo[];
		appCount: number;
	}>;
	total: number;
	page: number;
	pageCount: number;
	pageSize: number;
}

describe("管理员鉴权、限流与用户分页搜索", () => {
	let srv: TestServer;

	before(async () => {
		srv = await startTestServer();
	});

	after(async () => {
		await srv.close();
	});

	test("管理员接口鉴权与按 IP 限流：20 次失败后返回 429，未达上限前正确登录清空计数", async () => {
		// 缺少或错误密钥返回 401
		const noAuth = await adminFetch(srv.worker, "/admin/api/users", {
			adminKey: null,
			ip: "198.51.100.1",
		});
		assert.equal(noAuth.status, 401);

		// IP A：连续失败 19 次（未达 20 次上限），随后用正确密钥登录成功并清空计数
		const ipA = "198.51.100.10";
		for (let i = 0; i < 19; i++) {
			const res = await adminFetch(srv.worker, "/admin/api/users", {
				adminKey: "wrong-key",
				ip: ipA,
			});
			assert.equal(res.status, 401);
		}
		const okA = await adminFetch(srv.worker, "/admin/api/users", { ip: ipA });
		assert.equal(okA.status, 200);

		// 失败计数已清空：再错一次仍返回 401 而不是 429
		const failAfterClear = await adminFetch(srv.worker, "/admin/api/users", {
			adminKey: "wrong-key",
			ip: ipA,
		});
		assert.equal(failAfterClear.status, 401);

		// IP B：连续失败 20 次达到上限，之后即便使用正确密钥也被限流返回 429
		const ipB = "198.51.100.20";
		for (let i = 0; i < 20; i++) {
			const res = await adminFetch(srv.worker, "/admin/api/users", {
				adminKey: "wrong-key",
				ip: ipB,
			});
			assert.equal(res.status, 401);
		}
		const limitedWithGoodKey = await adminFetch(
			srv.worker,
			"/admin/api/users",
			{ ip: ipB },
		);
		assert.equal(limitedWithGoodKey.status, 429);

		// 其他独立 IP 不受影响
		const okOtherIp = await adminFetch(srv.worker, "/admin/api/users", {
			ip: "198.51.100.30",
		});
		assert.equal(okOtherIp.status, 200);
	});

	test("GET /admin/api/users 分页、搜索以及 keyCount === 0 新用户返回 devices: []", async () => {
		// 创建 12 个用户：u01 有设备，其余 11 个 keyCount === 0
		const first = await createActiveUser(srv.worker, "page-user-01", {
			email: "first@alpha.example",
		});
		const devKey = await createKey(srv.worker, first.cookie, {
			type: "device",
			name: "admin-list-mac",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "devadmin01",
			name: "Admin Visible Mac",
			platform: "darwin",
		});

		try {
			await createUser(srv.worker, "page-user-02", "second@beta.example");
			for (let i = 3; i <= 12; i++) {
				const num = String(i).padStart(2, "0");
				await createUser(srv.worker, `page-user-${num}`);
			}

			// 第 1 页：10 条
			const page1Res = await adminFetch(srv.worker, "/admin/api/users?page=1");
			assert.equal(page1Res.status, 200);
			const page1 = (await page1Res.json()) as AdminUsersResponse;
			assert.equal(page1.total, 12);
			assert.equal(page1.page, 1);
			assert.equal(page1.pageCount, 2);
			assert.equal(page1.pageSize, 10);
			assert.equal(page1.users.length, 10);

			const firstRow = page1.users.find((u) => u.username === "page-user-01");
			assert.ok(firstRow);
			assert.equal(firstRow.keyCount, 1);
			assert.equal(firstRow.devices.length, 1);
			assert.equal(firstRow.devices[0]?.name, "Admin Visible Mac");
			assert.equal(firstRow.devices[0]?.online, true);

			// keyCount === 0 的新用户正常返回 devices: []
			const zeroKeyUsers = page1.users.filter((u) => u.keyCount === 0);
			assert.equal(zeroKeyUsers.length, 9);
			for (const u of zeroKeyUsers) {
				assert.deepEqual(u.devices, []);
			}

			// 第 2 页：剩余 2 条；越界页码自动钳位到末页
			const page2Res = await adminFetch(srv.worker, "/admin/api/users?page=2");
			const page2 = (await page2Res.json()) as AdminUsersResponse;
			assert.equal(page2.page, 2);
			assert.equal(page2.users.length, 2);

			const overflowRes = await adminFetch(
				srv.worker,
				"/admin/api/users?page=99",
			);
			const overflow = (await overflowRes.json()) as AdminUsersResponse;
			assert.equal(overflow.page, 2);
			assert.equal(overflow.users.length, 2);

			// 非法页码返回 400
			const invalidPage = await adminFetch(
				srv.worker,
				"/admin/api/users?page=0",
			);
			assert.equal(invalidPage.status, 400);

			// 按用户名和邮箱搜索（大小写不敏感）
			const byUsername = (await (
				await adminFetch(srv.worker, "/admin/api/users?q=USER-12")
			).json()) as AdminUsersResponse;
			assert.equal(byUsername.total, 1);
			assert.equal(byUsername.users[0]?.username, "page-user-12");

			const byEmail = (await (
				await adminFetch(srv.worker, "/admin/api/users?q=BETA.EXAMPLE")
			).json()) as AdminUsersResponse;
			assert.equal(byEmail.total, 1);
			assert.equal(byEmail.users[0]?.username, "page-user-02");

			// 吊销唯一设备密钥（keyCount 归 0）后，管理页仍能看到已注册的离线设备
			const revokeRes = await apiFetch(
				srv.worker,
				`/api/me/keys/${devKey.key.id}/revoke`,
				{ cookie: first.cookie, body: {} },
			);
			assert.equal(revokeRes.status, 200);
			const afterRevoke = (await (
				await adminFetch(srv.worker, "/admin/api/users?q=page-user-01")
			).json()) as AdminUsersResponse;
			const updatedFirst = afterRevoke.users[0];
			assert.ok(updatedFirst);
			assert.equal(updatedFirst.keyCount, 0);
			assert.equal(updatedFirst.devices.length, 1);
			assert.equal(updatedFirst.devices[0]?.name, "Admin Visible Mac");
			assert.equal(updatedFirst.devices[0]?.online, false);
		} finally {
			device.close();
		}
	});

	test("POST /api/login 按账号与按 IP 限流，并在登录成功后清空账号失败计数", async () => {
		const { password } = await createActiveUser(srv.worker, "login-rate-user");

		// 账号限流：同一账号在不同 IP 连续失败 10 次后，即便换新 IP 用正确密码也返回 401
		for (let i = 0; i < 10; i++) {
			const res = await apiFetch(srv.worker, "/api/login", {
				ip: `203.0.113.${10 + i}`,
				body: { identifier: "login-rate-user", password: "wrong-password-123" },
			});
			assert.equal(res.status, 401);
		}
		const blockedByAccount = await apiFetch(srv.worker, "/api/login", {
			ip: "203.0.113.99",
			body: { identifier: "login-rate-user", password },
		});
		assert.equal(blockedByAccount.status, 401);

		// IP 限流：同一 IP 连续失败 20 次后直接返回 429
		const floodIp = "203.0.113.200";
		for (let i = 0; i < 20; i++) {
			const res = await apiFetch(srv.worker, "/api/login", {
				ip: floodIp,
				body: { identifier: `missing-user-${i}`, password: "wrong-password" },
			});
			assert.equal(res.status, 401);
		}
		const blockedByIp = await apiFetch(srv.worker, "/api/login", {
			ip: floodIp,
			body: { identifier: "login-rate-user", password },
		});
		assert.equal(blockedByIp.status, 429);

		// 未达账号上限前成功登录会清空账号失败计数
		const okUser = await createActiveUser(srv.worker, "login-reset-user");
		for (let i = 0; i < 9; i++) {
			const res = await apiFetch(srv.worker, "/api/login", {
				ip: `203.0.113.${50 + i}`,
				body: {
					identifier: "login-reset-user",
					password: "wrong-password-123",
				},
			});
			assert.equal(res.status, 401);
		}
		const loginOk = await apiFetch(srv.worker, "/api/login", {
			ip: "203.0.113.70",
			body: { identifier: "login-reset-user", password: okUser.password },
		});
		assert.equal(loginOk.status, 200);
		// 计数清空后再失败 1 次，仍可正常登录
		const oneFail = await apiFetch(srv.worker, "/api/login", {
			ip: "203.0.113.71",
			body: { identifier: "login-reset-user", password: "wrong-password-123" },
		});
		assert.equal(oneFail.status, 401);
		const loginAgain = await apiFetch(srv.worker, "/api/login", {
			ip: "203.0.113.72",
			body: { identifier: "login-reset-user", password: okUser.password },
		});
		assert.equal(loginAgain.status, 200);
	});
});

describe("账号禁用、删除与邮箱注册集成测试", { concurrency: true }, () => {
	let srv: TestServer;

	before(async () => {
		srv = await startTestServer({
			allowRegistration: true,
			emailFrom: "noreply@bridge.test",
			mockEmail: true,
		});
	});

	after(async () => {
		await srv.close();
	});

	test("禁用用户后会话失效、密钥返回 401、在线设备收到 CLOSE_REVOKED (4003)，启用后恢复", async () => {
		const { user, cookie, password } = await createActiveUser(
			srv.worker,
			"disable-target",
		);
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "disable-mac",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "disable-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "devdisable1",
			name: "Disable Mac",
		});

		let reconnected: Awaited<ReturnType<typeof connectDevice>> | undefined;
		try {
			// 禁用用户
			const disableRes = await adminFetch(
				srv.worker,
				`/admin/api/users/${user.id}/disable`,
				{ body: {} },
			);
			assert.equal(disableRes.status, 200);

			// 网页会话立即失效，重新登录也被拒绝
			assert.equal(
				(await apiFetch(srv.worker, "/api/me", { cookie })).status,
				401,
			);
			const disabledLogin = await loginUser(
				srv.worker,
				"disable-target",
				password,
			);
			assert.equal(disabledLogin.status, 401);

			// 设备密钥与连接器密钥鉴权均返回 401
			assert.equal(
				(await srv.worker.fetch(`${ORIGIN}/${devKey.token}/devices`)).status,
				401,
			);
			const mcpDisabled = await srv.worker.fetch(
				`${ORIGIN}/${connKey.token}/mcp`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "list_devices", arguments: {} },
					}),
				},
			);
			assert.equal(mcpDisabled.status, 401);

			// 在线设备收到 CLOSE_REVOKED (4003)
			const closeInfo = await device.waitForClose();
			assert.equal(closeInfo.code, CLOSE_REVOKED);
			assert.equal(closeInfo.reason, "revoked");

			// 重新启用后：旧会话保持失效，但可重新登录，且原设备/连接器密钥恢复可用
			const enableRes = await adminFetch(
				srv.worker,
				`/admin/api/users/${user.id}/enable`,
				{ body: {} },
			);
			assert.equal(enableRes.status, 200);

			assert.equal(
				(await apiFetch(srv.worker, "/api/me", { cookie })).status,
				401,
			);
			const relogin = await loginUser(srv.worker, "disable-target", password);
			assert.equal(relogin.status, 200);
			assert.ok(relogin.cookie);

			reconnected = await connectDevice(srv.worker, devKey.token, {
				device: "devdisable1",
				name: "Disable Mac",
			});
			const listResult = await callMcpTool(
				srv.worker,
				connKey.token,
				"list_devices",
			);
			assert.match(mcpText(listResult), /Disable Mac（在线/);
		} finally {
			device.close();
			reconnected?.close();
		}
	});

	test("删除用户后设备断开、会话与密钥全部清除且用户名与邮箱可复用", async () => {
		const { user, cookie, password } = await createActiveUser(
			srv.worker,
			"delete-target",
			{ email: "delete-target@example.com" },
		);
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "delete-mac",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "delete-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "devdelete01",
			name: "Delete Mac",
		});

		try {
			// 未传 confirm: true 被拒绝
			const unconfirmed = await adminFetch(
				srv.worker,
				`/admin/api/users/${user.id}/delete`,
				{ body: {} },
			);
			assert.equal(unconfirmed.status, 400);

			// 确认删除
			const deleteRes = await adminFetch(
				srv.worker,
				`/admin/api/users/${user.id}/delete`,
				{ body: { confirm: true } },
			);
			assert.equal(deleteRes.status, 200);

			// 在线设备收到 CLOSE_REVOKED (4003)
			const closeInfo = await device.waitForClose();
			assert.equal(closeInfo.code, CLOSE_REVOKED);

			// 会话、登录、设备密钥和连接器密钥全部失效
			assert.equal(
				(await apiFetch(srv.worker, "/api/me", { cookie })).status,
				401,
			);
			assert.equal(
				(await loginUser(srv.worker, "delete-target", password)).status,
				401,
			);
			assert.equal(
				(
					await connectDeviceRaw(srv.worker, devKey.token, {
						device: "devdelete01",
					})
				).status,
				401,
			);
			assert.equal(
				(
					await srv.worker.fetch(`${ORIGIN}/${connKey.token}/mcp`, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Accept: "application/json, text/event-stream",
						},
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: 1,
							method: "tools/call",
							params: { name: "list_devices", arguments: {} },
						}),
					})
				).status,
				401,
			);

			// 用户已从列表消失，原用户名和邮箱可重新创建
			const searchRes = (await (
				await adminFetch(srv.worker, "/admin/api/users?q=delete-target")
			).json()) as AdminUsersResponse;
			assert.equal(searchRes.total, 0);

			const recreated = await createUser(
				srv.worker,
				"delete-target",
				"delete-target@example.com",
			);
			assert.notEqual(recreated.user.id, user.id);
		} finally {
			device.close();
		}
	});

	test("邮箱自助注册：已存在用户名直接返回 409 不发信；发信失败返回 503 并回滚冷却后可立即重试", async () => {
		assert.ok(srv.mockEmail, "需要启用 mockEmail worker");
		await createUser(srv.worker, "taken-reg-user");

		// 清空 mock 邮件记录
		await srv.mockEmail.fetch("https://mock-email.local/reset", {
			method: "POST",
			body: JSON.stringify({ failRecipients: ["fail-once@example.com"] }),
		});

		// 1. 已存在的用户名在 /api/email/register/start 直接返回 409，且不触发发信
		const conflictRes = await apiFetch(
			srv.worker,
			"/api/email/register/start",
			{
				ip: "203.0.113.10",
				body: {
					username: "taken-reg-user",
					email: "unused@example.com",
					password: "password1234",
				},
			},
		);
		assert.equal(conflictRes.status, 409);
		const conflictBody = (await conflictRes.json()) as { error: string };
		assert.match(conflictBody.error, /已被使用/);

		const sentAfterConflict = (await (
			await srv.mockEmail.fetch("https://mock-email.local/sent")
		).json()) as Array<{ to: string; text: string }>;
		assert.equal(sentAfterConflict.length, 0);

		// 2. 发信失败返回 503 并回滚频控，恢复发信后立即可再次 start 并完成注册
		const failedSendRes = await apiFetch(
			srv.worker,
			"/api/email/register/start",
			{
				ip: "203.0.113.11",
				body: {
					username: "retry-reg-user",
					email: "fail-once@example.com",
					password: "password1234",
				},
			},
		);
		assert.equal(failedSendRes.status, 503);

		// 解除失败注入，立刻重试应直接成功而不受 60 秒重发冷却限制
		await srv.mockEmail.fetch("https://mock-email.local/reset", {
			method: "POST",
			body: JSON.stringify({ failRecipients: [] }),
		});
		const retryStartRes = await apiFetch(
			srv.worker,
			"/api/email/register/start",
			{
				ip: "203.0.113.11",
				body: {
					username: "retry-reg-user",
					email: "fail-once@example.com",
					password: "password1234",
				},
			},
		);
		assert.equal(retryStartRes.status, 200);
		const { flow } = (await retryStartRes.json()) as { flow: string };

		const sentEmails = (await (
			await srv.mockEmail.fetch("https://mock-email.local/sent")
		).json()) as Array<{ to: string; text: string }>;
		assert.equal(sentEmails.length, 1);
		assert.equal(sentEmails[0]?.to, "fail-once@example.com");
		const codeMatch = sentEmails[0]?.text.match(
			/验证码：([0-9A-Z]{4}-[0-9A-Z]{4})/,
		);
		assert.ok(codeMatch?.[1], `邮件正文未找到验证码: ${sentEmails[0]?.text}`);

		const finishRes = await apiFetch(srv.worker, "/api/email/register/finish", {
			ip: "203.0.113.11",
			body: { flow, code: codeMatch[1] },
		});
		assert.equal(finishRes.status, 200);

		const newLogin = await loginUser(
			srv.worker,
			"retry-reg-user",
			"password1234",
		);
		assert.equal(newLogin.status, 200);
	});
});

describe("EmailChallenges 单元测试（node:sqlite）", () => {
	test("start / verify / 5 次错误锁定 / 60s 重发冷却与重置尝试次数", async () => {
		const db = new DatabaseSync(":memory:");
		try {
			const challenges = new EmailChallenges(createSqliteStorage(db));
			challenges.migrate();

			const initial = await newEmailCode();
			const started = challenges.start(
				{
					purpose: "register",
					email: "alice@example.com",
					userId: null,
					username: "alice",
					passwordHash: "hash-1",
					sessionHash: null,
				},
				initial.challenge,
				"198.51.100.1",
			);
			assert.equal(started, true);

			// 60 秒冷却期内禁止重发
			const pending = challenges.find(initial.challenge.id, "register", null);
			assert.ok(pending);
			const blockedResend = await newEmailCode(initial.flow);
			assert.equal(
				challenges.resend(pending, blockedResend.challenge, "198.51.100.1"),
				false,
			);

			// 5 次错误验证码触发锁定，第 6 次即便使用正确验证码也返回 null
			const wrongProof = await emailProof(
				initial.flow,
				initial.code === "00000000" ? "11111111" : "00000000",
			);
			assert.ok(wrongProof);
			for (let i = 0; i < 5; i++) {
				assert.equal(challenges.verify(wrongProof, "register", null), null);
			}
			const rightProof = await emailProof(
				initial.flow,
				`${initial.code.slice(0, 4).toLowerCase()}-${initial.code.slice(4)}`,
			);
			assert.ok(rightProof);
			assert.equal(
				challenges.verify(rightProof, "register", null),
				null,
				"错误满 5 次后正确验证码也应被锁定拒绝",
			);

			// 模拟超过 60 秒冷却：允许重发，且重置 attempts 并替换验证码
			db.prepare("UPDATE email_sends SET sent_at = sent_at - 61000").run();
			const pendingLocked = challenges.find(
				initial.challenge.id,
				"register",
				null,
			);
			assert.ok(pendingLocked);
			const resent = await newEmailCode(initial.flow);
			assert.equal(
				challenges.resend(pendingLocked, resent.challenge, "198.51.100.1"),
				true,
			);

			// 旧验证码失效，新验证码（含小写与连字符格式）验证通过
			assert.equal(challenges.verify(rightProof, "register", null), null);
			const newProof = await emailProof(
				initial.flow,
				`${resent.code.slice(0, 4)}-${resent.code.slice(4)}`.toLowerCase(),
			);
			assert.ok(newProof);
			const verified = challenges.verify(newProof, "register", null);
			assert.ok(verified);
			assert.equal(verified.email, "alice@example.com");
			assert.equal(verified.username, "alice");
		} finally {
			db.close();
		}
	});

	test("rollbackSend 仅回滚最近一次发信记录，回滚后立即可重发并保留早先频控计数", async () => {
		const db = new DatabaseSync(":memory:");
		try {
			const challenges = new EmailChallenges(createSqliteStorage(db));
			challenges.migrate();

			const email = "bob@example.com";
			const ip = "198.51.100.2";

			// 先积累 4 次已过冷却期的历史发信（单邮箱 15 分钟窗口上限为 5 次）
			const baseNow = Date.now();
			const insertSend = db.prepare(
				"INSERT INTO email_sends (email, ip, sent_at) VALUES (?, ?, ?)",
			);
			for (let i = 4; i >= 1; i--) {
				insertSend.run(email, ip, baseNow - i * 120_000);
			}

			// 第 5 次 start 成功占满单邮箱上限，且进入 60s 冷却
			const first = await newEmailCode();
			assert.equal(
				challenges.start(
					{
						purpose: "reset",
						email,
						userId: "u-bob",
						username: null,
						passwordHash: null,
						sessionHash: null,
					},
					first.challenge,
					ip,
				),
				true,
			);

			// 此时既受 60s 冷却也受 5 次上限限制，resend 失败
			const pending = challenges.find(first.challenge.id, "reset", null);
			assert.ok(pending);
			const second = await newEmailCode(first.flow);
			assert.equal(challenges.resend(pending, second.challenge, ip), false);

			// rollbackSend 仅撤销刚才失败的第 5 次发送，立即允许再次 resend
			challenges.rollbackSend(email, ip);
			assert.equal(challenges.resend(pending, second.challenge, ip), true);

			// 此时窗口内再次达到 5 次（4 次历史 + 1 次重发），即便回退最后一条的时间仍应触达 5 次上限
			db.prepare(
				"UPDATE email_sends SET sent_at = sent_at - 61000 WHERE rowid = (SELECT max(rowid) FROM email_sends)",
			).run();
			const third = await newEmailCode(first.flow);
			assert.equal(
				challenges.resend(pending, third.challenge, ip),
				false,
				"rollbackSend 不应误删更早的历史发信计数",
			);

			// 同 IP 15 分钟窗口上限为 20 次：向不同邮箱发满 20 次后第 21 次被拒绝
			const floodIp = "198.51.100.99";
			for (let i = 0; i < 20; i++) {
				const code = await newEmailCode();
				assert.equal(
					challenges.start(
						{
							purpose: "register",
							email: `user-${i}@example.com`,
							userId: null,
							username: `user${i}`,
							passwordHash: "h",
							sessionHash: null,
						},
						code.challenge,
						floodIp,
					),
					true,
				);
			}
			const overIpLimit = await newEmailCode();
			assert.equal(
				challenges.start(
					{
						purpose: "register",
						email: "user-20@example.com",
						userId: null,
						username: "user20",
						passwordHash: "h",
						sessionHash: null,
					},
					overIpLimit.challenge,
					floodIp,
				),
				false,
			);
		} finally {
			db.close();
		}
	});
});

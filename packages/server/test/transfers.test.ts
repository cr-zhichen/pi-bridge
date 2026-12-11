import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
	adminFetch,
	callMcpTool,
	connectDevice,
	createActiveUser,
	createKey,
	mcpText,
	ORIGIN,
	startTestServer,
	type TestServer,
} from "./helpers.ts";

interface UploadSlot {
	file_id: string;
	upload_url: string;
	upload_token: string;
	expires_at: string;
	max_bytes: number;
}

interface UploadResult {
	file_id: string;
	download_url: string;
	download_expires_at: string;
	file_expires_at: string;
}

/** 借助未声明 upload_file 能力的设备连接，通过 MCP upload_file 签发真实上传令牌。 */
async function createUploadSlot(
	srv: TestServer,
	connectorToken: string,
	deviceId: string,
	fileName = "sample.bin",
): Promise<UploadSlot> {
	const result = await callMcpTool(srv.worker, connectorToken, "upload_file", {
		session_id: `${deviceId}.s1`,
		path: `/tmp/${fileName}`,
		file_name: fileName,
	});
	assert.notEqual(result.isError, true);
	return JSON.parse(mcpText(result)) as UploadSlot;
}

async function putBytes(
	srv: TestServer,
	slot: UploadSlot,
	bytes: Uint8Array,
	token = slot.upload_token,
): Promise<Response> {
	return (await srv.worker.fetch(slot.upload_url, {
		method: "PUT",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Length": String(bytes.byteLength),
		},
		body: bytes,
	})) as unknown as Response;
}

describe("临时文件传输 transfers 集成测试", () => {
	let srv: TestServer;

	before(async () => {
		srv = await startTestServer();
	});

	after(async () => {
		await srv.close();
	});

	test("协议、方法与路由边界：非 HTTPS 返回 400，非法方法返回 405，非法 fileId 返回 404", async () => {
		const fakeId = "0123456789abcdef0123456789abcdef";

		// 非 HTTPS（本地 loopback http:// 可通过 OAuthProvider 校验后命中 transfers 的 HTTPS 检查）
		const httpRes = await srv.worker.fetch(
			`http://127.0.0.1/transfers/${fakeId}`,
			{ method: "GET" },
		);
		assert.equal(httpRes.status, 400);

		// 不支持的方法返回 405 且带 Allow 头
		const postRes = await srv.worker.fetch(`${ORIGIN}/transfers/${fakeId}`, {
			method: "POST",
		});
		assert.equal(postRes.status, 405);
		assert.equal(postRes.headers.get("Allow"), "GET, PUT");

		// 非 32 位小写 hex 的 fileId 返回 404
		assert.equal(
			(await srv.worker.fetch(`${ORIGIN}/transfers/not-a-valid-id`)).status,
			404,
		);
		assert.equal(
			(await srv.worker.fetch(`${ORIGIN}/transfers/${fakeId}/extra`)).status,
			404,
		);
	});

	test("正常 HTTPS 上传与下载：校验状态码、安全响应头与中文文件名编码", async () => {
		const { cookie } = await createActiveUser(srv.worker, "tr-normal");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "tr-mac",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "tr-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "devtr0001",
			name: "Transfer Mac",
		});

		try {
			const slot = await createUploadSlot(
				srv,
				connKey.token,
				"devtr0001",
				"季度报告 (2026).txt",
			);
			const payload = new TextEncoder().encode("transfer-content-你好-2026");

			const putRes = await putBytes(srv, slot, payload);
			assert.equal(putRes.status, 201);
			assert.equal(putRes.headers.get("Cache-Control"), "no-store");

			const uploaded = (await putRes.json()) as UploadResult;
			assert.equal(uploaded.file_id, slot.file_id);
			assert.ok(uploaded.download_url.startsWith("https://"));

			const getRes = await srv.worker.fetch(uploaded.download_url);
			assert.equal(getRes.status, 200);
			assert.equal(getRes.headers.get("Cache-Control"), "private, no-store");
			assert.equal(
				getRes.headers.get("Content-Type"),
				"application/octet-stream",
			);
			assert.equal(getRes.headers.get("X-Content-Type-Options"), "nosniff");
			assert.equal(
				getRes.headers.get("Content-Length"),
				String(payload.byteLength),
			);
			const disposition = getRes.headers.get("Content-Disposition") ?? "";
			assert.match(disposition, /^attachment;/);
			assert.match(disposition, /filename\*=UTF-8''/);
			assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), payload);
		} finally {
			device.close();
		}
	});

	test("上传鉴权与大小校验：缺少令牌 401、无效令牌 403、缺少 Content-Length 411、超过 50 MB 413", async () => {
		const { cookie } = await createActiveUser(srv.worker, "tr-errors");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "tr-err-mac",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "tr-err-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "devtr0002",
			name: "Error Mac",
		});

		try {
			const slot = await createUploadSlot(srv, connKey.token, "devtr0002");

			// 缺少 Authorization 头 -> 401
			const missingAuth = await srv.worker.fetch(slot.upload_url, {
				method: "PUT",
			});
			assert.equal(missingAuth.status, 401);

			// 格式不合法的 Authorization 头 -> 401
			const malformedAuth = await srv.worker.fetch(slot.upload_url, {
				method: "PUT",
				headers: { Authorization: "Bearer short" },
			});
			assert.equal(malformedAuth.status, 401);

			// 无效的 32 位令牌 -> 403
			const wrongToken = "0".repeat(32);
			const invalidAuth = await putBytes(
				srv,
				slot,
				new TextEncoder().encode("x"),
				wrongToken,
			);
			assert.equal(invalidAuth.status, 403);

			// 缺少 Content-Length（通过 ReadableStream 发送分块传输请求）-> 411
			const streamBody = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("chunked"));
					controller.close();
				},
			});
			const missingLength = await srv.worker.fetch(slot.upload_url, {
				method: "PUT",
				headers: { Authorization: `Bearer ${slot.upload_token}` },
				body: streamBody,
				duplex: "half",
			} as RequestInit);
			assert.equal(missingLength.status, 411);

			// 超过 50 MB（50,000,001 字节）-> 413
			const oversized = new Uint8Array(50_000_001);
			const tooLarge = await putBytes(srv, slot, oversized);
			assert.equal(tooLarge.status, 413);

			// 上述校验失败未消耗占位令牌，正常大小上传仍可成功
			const okRes = await putBytes(
				srv,
				slot,
				new TextEncoder().encode("valid-after-errors"),
			);
			assert.equal(okRes.status, 201);
		} finally {
			device.close();
		}
	});

	test("ETag 并发防重放：单令牌仅可上传一次，重复或并发 PUT 返回 403/409", async () => {
		const { cookie } = await createActiveUser(srv.worker, "tr-replay");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "tr-replay-mac",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "tr-replay-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "devtr0003",
			name: "Replay Mac",
		});

		try {
			// 1. 顺序重放：上传一次成功后，再次 PUT 返回 403
			const slot1 = await createUploadSlot(
				srv,
				connKey.token,
				"devtr0003",
				"once.txt",
			);
			const first = await putBytes(
				srv,
				slot1,
				new TextEncoder().encode("first-upload"),
			);
			assert.equal(first.status, 201);

			const replay = await putBytes(
				srv,
				slot1,
				new TextEncoder().encode("second-upload"),
			);
			assert.ok(
				replay.status === 403 || replay.status === 409,
				`重放上传预期返回 403 或 409，实际为 ${replay.status}`,
			);

			// 2. 并发 PUT：同一令牌同时发起两次上传，恰有一次返回 201，另一请求返回 403 或 409
			const slot2 = await createUploadSlot(
				srv,
				connKey.token,
				"devtr0003",
				"race.txt",
			);
			const bodyA = new TextEncoder().encode("race-payload-A");
			const bodyB = new TextEncoder().encode("race-payload-B");
			const [resA, resB] = await Promise.all([
				putBytes(srv, slot2, bodyA),
				putBytes(srv, slot2, bodyB),
			]);
			const statuses = [resA.status, resB.status].sort((a, b) => a - b);
			assert.equal(statuses[0], 201);
			assert.ok(
				statuses[1] === 403 || statuses[1] === 409,
				`并发上传失败方预期返回 403 或 409，实际为 ${statuses[1]}`,
			);

			const winnerRes = resA.status === 201 ? resA : resB;
			const expectedText =
				resA.status === 201 ? "race-payload-A" : "race-payload-B";
			const uploaded = (await winnerRes.json()) as UploadResult;
			const downloaded = await srv.worker.fetch(uploaded.download_url);
			assert.equal(downloaded.status, 200);
			assert.equal(await downloaded.text(), expectedText);
		} finally {
			device.close();
		}
	});

	test("下载签名校验：篡改 signature、篡改 expires 或过期时间戳均返回 404", async () => {
		const { cookie } = await createActiveUser(srv.worker, "tr-sign");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "tr-sign-mac",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "tr-sign-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "devtr0004",
			name: "Sign Mac",
		});

		try {
			const slot = await createUploadSlot(srv, connKey.token, "devtr0004");
			const putRes = await putBytes(
				srv,
				slot,
				new TextEncoder().encode("signed-file"),
			);
			assert.equal(putRes.status, 201);
			const { download_url } = (await putRes.json()) as UploadResult;

			// 正常链接返回 200
			assert.equal((await srv.worker.fetch(download_url)).status, 200);

			// 缺少签名或过期参数 -> 404
			const missingParams = new URL(download_url);
			missingParams.search = "";
			assert.equal((await srv.worker.fetch(missingParams.href)).status, 404);

			// 篡改 signature（翻转末位 hex）-> 404
			const tamperedSig = new URL(download_url);
			const sig = tamperedSig.searchParams.get("signature") ?? "";
			const flipped = sig.endsWith("0")
				? `${sig.slice(0, -1)}1`
				: `${sig.slice(0, -1)}0`;
			tamperedSig.searchParams.set("signature", flipped);
			assert.equal((await srv.worker.fetch(tamperedSig.href)).status, 404);

			// 篡改 expires（延后 1 秒导致签名不匹配）-> 404
			const tamperedExp = new URL(download_url);
			const exp = Number(tamperedExp.searchParams.get("expires"));
			tamperedExp.searchParams.set("expires", String(exp + 1_000));
			assert.equal((await srv.worker.fetch(tamperedExp.href)).status, 404);

			// 过期时间戳 -> 404
			const expired = new URL(download_url);
			expired.searchParams.set("expires", String(Date.now() - 1_000));
			assert.equal((await srv.worker.fetch(expired.href)).status, 404);
		} finally {
			device.close();
		}
	});

	test("禁用用户后已签发的上传令牌（403）和下载链接（404）立即被拦截，重新启用后恢复", async () => {
		const { user, cookie } = await createActiveUser(srv.worker, "tr-disable");
		const devKey = await createKey(srv.worker, cookie, {
			type: "device",
			name: "tr-disable-mac",
		});
		const connKey = await createKey(srv.worker, cookie, {
			type: "connector",
			name: "tr-disable-conn",
			accessMode: "all",
		});
		const device = await connectDevice(srv.worker, devKey.token, {
			device: "devtr0005",
			name: "Disable Transfer Mac",
		});

		try {
			// 签发槽位 A（尚未上传）与槽位 B（已完成上传并生成下载链接）
			const pendingSlot = await createUploadSlot(
				srv,
				connKey.token,
				"devtr0005",
				"pending.txt",
			);
			const uploadedSlot = await createUploadSlot(
				srv,
				connKey.token,
				"devtr0005",
				"done.txt",
			);
			const putDone = await putBytes(
				srv,
				uploadedSlot,
				new TextEncoder().encode("already-uploaded"),
			);
			assert.equal(putDone.status, 201);
			const { download_url } = (await putDone.json()) as UploadResult;

			// 管理员禁用该用户
			const disableRes = await adminFetch(
				srv.worker,
				`/admin/api/users/${user.id}/disable`,
				{ body: {} },
			);
			assert.equal(disableRes.status, 200);

			// 禁用期间：已签发上传令牌被拦截返回 403，已生成下载链接被拦截返回 404
			const blockedPut = await putBytes(
				srv,
				pendingSlot,
				new TextEncoder().encode("while-disabled"),
			);
			assert.equal(blockedPut.status, 403);

			const blockedGet = await srv.worker.fetch(download_url);
			assert.equal(blockedGet.status, 404);

			// 重新启用用户后：原上传令牌与原下载链接均恢复可用
			const enableRes = await adminFetch(
				srv.worker,
				`/admin/api/users/${user.id}/enable`,
				{ body: {} },
			);
			assert.equal(enableRes.status, 200);

			const restoredPut = await putBytes(
				srv,
				pendingSlot,
				new TextEncoder().encode("after-reenable"),
			);
			assert.equal(restoredPut.status, 201);

			const restoredGet = await srv.worker.fetch(download_url);
			assert.equal(restoredGet.status, 200);
			assert.equal(await restoredGet.text(), "already-uploaded");
		} finally {
			device.close();
		}
	});
});

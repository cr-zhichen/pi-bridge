import { WorkerEntrypoint } from "cloudflare:workers";

interface RecordedEmail {
	from: string;
	to: string;
	subject: string;
	text: string;
}

const sentEmails: RecordedEmail[] = [];
const failRecipients = new Set<string>();

export default class MockEmailWorker extends WorkerEntrypoint {
	async send(message: {
		from: string;
		to: string | string[];
		subject?: string;
		text?: string;
	}): Promise<{ messageId: string }> {
		const recipients = Array.isArray(message.to) ? message.to : [message.to];
		for (const recipient of recipients) {
			if (failRecipients.has(recipient)) {
				throw new Error(`simulated send failure for ${recipient}`);
			}
		}
		for (const recipient of recipients) {
			sentEmails.push({
				from: message.from,
				to: recipient,
				subject: message.subject ?? "",
				text: message.text ?? "",
			});
		}
		return { messageId: `mock-${sentEmails.length}` };
	}

	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (request.method === "GET" && url.pathname === "/sent") {
			return Response.json(sentEmails);
		}
		if (request.method === "POST" && url.pathname === "/reset") {
			sentEmails.length = 0;
			failRecipients.clear();
			const body = (await request.json().catch(() => ({}))) as {
				failRecipients?: string[];
			};
			for (const recipient of body.failRecipients ?? []) {
				failRecipients.add(recipient);
			}
			return Response.json({ ok: true });
		}
		return new Response("Not Found", { status: 404 });
	}
}

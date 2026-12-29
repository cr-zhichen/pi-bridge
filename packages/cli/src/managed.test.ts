import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { ensureManagedMain, handoffTarget, managedMain } from "./managed.ts";

function setup(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-bridge-managed-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dataDir = join(root, ".pi-bridge");
	return {
		dataDir,
		managed: managedMain(dataDir),
		globalMain: writePackage(join(root, "global", "main.js"), "0.18.0"),
	};
}

function writePackage(main: string, version: string): string {
	mkdirSync(dirname(main), { recursive: true });
	writeFileSync(main, `// ${version}\n`);
	writeFileSync(
		join(dirname(main), "package.json"),
		JSON.stringify({ version }),
	);
	return main;
}

test("全局安装首次设置后台服务时复制到用户目录，之后由那份运行", (t) => {
	const { dataDir, managed, globalMain } = setup(t);
	assert.equal(handoffTarget(globalMain, "0.18.0", dataDir), undefined);

	assert.equal(ensureManagedMain(globalMain, dataDir), managed);
	assert.equal(readFileSync(managed, "utf8"), "// 0.18.0\n");
	assert.equal(handoffTarget(globalMain, "0.18.0", dataDir), managed);
});

test("用户目录里的版本更新后，旧的全局安装仍转交给它", (t) => {
	const { dataDir, managed, globalMain } = setup(t);
	writePackage(managed, "0.19.0");
	assert.equal(handoffTarget(globalMain, "0.18.0", dataDir), managed);
});

test("全局安装比用户目录里的新时不转交，设置后台服务会覆盖旧版本", (t) => {
	const { dataDir, managed, globalMain } = setup(t);
	writePackage(managed, "0.17.0");
	assert.equal(handoffTarget(globalMain, "0.18.0", dataDir), undefined);

	ensureManagedMain(globalMain, dataDir);
	assert.equal(readFileSync(managed, "utf8"), "// 0.18.0\n");
	assert.equal(handoffTarget(globalMain, "0.18.0", dataDir), managed);
});

test("已经运行用户目录里那份时不再转交或复制", (t) => {
	const { dataDir, managed } = setup(t);
	writePackage(managed, "0.18.0");
	assert.equal(handoffTarget(managed, "0.18.0", dataDir), undefined);
	assert.equal(ensureManagedMain(managed, dataDir), managed);
});

test("从源码运行时不使用用户目录里的安装", (t) => {
	const { dataDir, managed } = setup(t);
	writePackage(managed, "0.19.0");
	const source = "/repo/packages/cli/src/main.ts";
	assert.equal(handoffTarget(source, "0.18.0", dataDir), undefined);
	assert.equal(ensureManagedMain(source, dataDir), source);
});

import { notFound } from "./http.ts";

/**
 * macOS / Linux 一键安装脚本（POSIX /bin/sh）。
 *
 * 自动按需准备 Node.js 22.19+、Pi 0.99+ 与 @zgccrui/pi-bridge，
 * 并支持透传 --server / --token / --name / --service / --start 一条命令完成连接。
 *
 * 内部测试与镜像覆盖环境变量：
 * - PI_BRIDGE_NODE_DIST_URL：Node.js 22 分发目录，默认 https://nodejs.org/dist/latest-v22.x
 * - PI_BRIDGE_PI_INSTALL_URL：Pi 官方安装脚本地址，默认 https://pi.dev/install.sh
 * - PI_BRIDGE_PACKAGE_SPEC：pi-bridge 安装规格，默认 @zgccrui/pi-bridge
 */
export const INSTALL_SH = `#!/bin/sh
set -eu

NODE_DIST_URL="\${PI_BRIDGE_NODE_DIST_URL:-https://nodejs.org/dist/latest-v22.x}"
PI_INSTALL_URL="\${PI_BRIDGE_PI_INSTALL_URL:-https://pi.dev/install.sh}"
PACKAGE_SPEC="\${PI_BRIDGE_PACKAGE_SPEC:-@zgccrui/pi-bridge}"

BRIDGE_HOME="\${HOME}/.pi-bridge"
BRIDGE_NODE_DIR="\${BRIDGE_HOME}/node"
BRIDGE_NODE_CURRENT="\${BRIDGE_NODE_DIR}/current"
BRIDGE_PREFIX="\${BRIDGE_HOME}/prefix"
BRIDGE_BIN_DIR="\${BRIDGE_HOME}/bin"
BRIDGE_LAUNCHER="\${BRIDGE_BIN_DIR}/pi-bridge"

ORIG_PATH="\${PATH:-}"
HAD_SYSTEM_NODE=0
if command -v node >/dev/null 2>&1; then
	HAD_SYSTEM_NODE=1
fi
USED_MANAGED_NODE=0
TMP_DIR=""

SERVER=""
TOKEN=""
DEVICE_NAME=""
RUN_MODE=""
AUTO_UPDATE=0

cleanup() {
	if [ -n "\${TMP_DIR}" ]; then
		rm -rf "\${TMP_DIR}"
	fi
}
trap cleanup EXIT INT TERM

usage() {
	cat <<'EOF'
用法：
  curl -fsSL https://<服务地址>/install.sh | sh
  curl -fsSL https://<服务地址>/install.sh | sh -s -- --server <服务地址> --token <密钥> [--name <电脑名称>] [--service [--auto-update] | --start]

选项：
  --server <服务地址>   安装后登录到指定 pi-bridge 服务
  --token <密钥>        添加电脑时生成的设备密钥
  --name <电脑名称>     登录时指定的电脑名称
  --service             登录完成后设为开机后自动在后台运行
  --auto-update         开启自动更新（需配合 --service）
  --start               登录完成后在前台运行
  -h, --help            显示帮助
EOF
}

fail() {
	printf '错误：%s\\n' "$1" >&2
	exit 1
}

info() {
	printf '==> %s\\n' "$1"
}

ensure_tmp_dir() {
	if [ -z "\${TMP_DIR}" ]; then
		TMP_DIR=$(mktemp -d "\${TMPDIR:-/tmp}/pi-bridge-install.XXXXXX")
	fi
}

parse_args() {
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--server)
				[ "$#" -ge 2 ] || fail "--server 缺少参数值"
				SERVER="$2"
				shift 2
				;;
			--token)
				[ "$#" -ge 2 ] || fail "--token 缺少参数值"
				TOKEN="$2"
				shift 2
				;;
			--name)
				[ "$#" -ge 2 ] || fail "--name 缺少参数值"
				DEVICE_NAME="$2"
				shift 2
				;;
			--service)
				[ "\${RUN_MODE}" != "start" ] || fail "--service 与 --start 不能同时使用"
				RUN_MODE="service"
				shift
				;;
			--auto-update)
				AUTO_UPDATE=1
				shift
				;;
			--start)
				[ "\${RUN_MODE}" != "service" ] || fail "--service 与 --start 不能同时使用"
				RUN_MODE="start"
				shift
				;;
			-h|--help)
				usage
				exit 0
				;;
			*)
				fail "未知参数：$1"
				;;
		esac
	done

	if [ -n "\${SERVER}" ] && [ -z "\${TOKEN}" ]; then
		fail "指定 --server 时必须同时指定 --token"
	fi
	if [ -n "\${TOKEN}" ] && [ -z "\${SERVER}" ]; then
		fail "指定 --token 时必须同时指定 --server"
	fi
	if [ -n "\${RUN_MODE}" ] && [ -z "\${SERVER}" ]; then
		fail "--\${RUN_MODE} 需要同时指定 --server 和 --token"
	fi
	if [ "\${AUTO_UPDATE}" -eq 1 ] && [ "\${RUN_MODE}" != "service" ]; then
		fail "--auto-update 需要配合 --service 使用"
	fi
}

path_contains() {
	case ":\${1}:" in
		*":\${2}:"*) return 0 ;;
		*) return 1 ;;
	esac
}

prepend_path() {
	if [ -n "$1" ] && ! path_contains "\${PATH:-}" "$1"; then
		PATH="$1:\${PATH:-}"
		export PATH
	fi
}

append_path() {
	if [ -n "$1" ] && ! path_contains "\${PATH:-}" "$1"; then
		PATH="\${PATH:-}:$1"
		export PATH
	fi
}

node_is_supported() {
	"$1" -e 'const [a,b,c]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&(b>19||(b===19&&c>=0)))?0:1)' >/dev/null 2>&1
}

detect_platform() {
	case "$(uname -s)" in
		Darwin) printf 'darwin' ;;
		Linux) printf 'linux' ;;
		MINGW*|MSYS*|CYGWIN*)
			fail "当前为 Windows 环境，请在 PowerShell 或命令提示符中运行 install.ps1"
			;;
		*)
			fail "暂不支持的操作系统：$(uname -s)"
			;;
	esac
}

detect_arch() {
	case "$(uname -m)" in
		x86_64|amd64) printf 'x64' ;;
		arm64|aarch64) printf 'arm64' ;;
		armv7l) printf 'armv7l' ;;
		ppc64le) printf 'ppc64le' ;;
		s390x) printf 's390x' ;;
		*) fail "暂不支持的 CPU 架构：$(uname -m)" ;;
	esac
}

verify_sha256() {
	expected="$1"
	file_path="$2"
	if command -v sha256sum >/dev/null 2>&1; then
		actual=$(sha256sum "\${file_path}" | awk '{ print $1 }')
	elif command -v shasum >/dev/null 2>&1; then
		actual=$(shasum -a 256 "\${file_path}" | awk '{ print $1 }')
	else
		fail "缺少 sha256sum 或 shasum，无法校验下载文件"
	fi
	if [ "\${actual}" != "\${expected}" ]; then
		fail "Node.js 安装包校验失败（期望 \${expected}，实际 \${actual}）"
	fi
}

ensure_pi_node_link() {
	pi_node_base="\${XDG_DATA_HOME:-\${HOME}/.local/share}/pi-node"
	pi_node_current="\${pi_node_base}/current"
	if [ ! -e "\${pi_node_current}" ] && [ ! -L "\${pi_node_current}" ]; then
		mkdir -p "\${pi_node_base}"
		ln -s "\${BRIDGE_NODE_CURRENT}" "\${pi_node_current}"
	fi
}

ensure_node() {
	existing_node=$(command -v node 2>/dev/null || true)
	if [ -n "\${existing_node}" ] && node_is_supported "\${existing_node}" && command -v npm >/dev/null 2>&1; then
		info "已检测到 Node.js $("\${existing_node}" --version)"
		return 0
	fi

	if [ -x "\${BRIDGE_NODE_CURRENT}/bin/node" ] && node_is_supported "\${BRIDGE_NODE_CURRENT}/bin/node" && [ -x "\${BRIDGE_NODE_CURRENT}/bin/npm" ]; then
		prepend_path "\${BRIDGE_NODE_CURRENT}/bin"
		USED_MANAGED_NODE=1
		ensure_pi_node_link
		info "使用已安装的 Node.js $("\${BRIDGE_NODE_CURRENT}/bin/node" --version)"
		return 0
	fi

	node_platform=$(detect_platform)
	node_arch=$(detect_arch)
	ensure_tmp_dir

	info "正在下载 Node.js 22（\${node_platform}-\${node_arch}）"
	shasums_path="\${TMP_DIR}/SHASUMS256.txt"
	curl -fsSL "\${NODE_DIST_URL}/SHASUMS256.txt" -o "\${shasums_path}" || fail "无法获取 Node.js 版本清单：\${NODE_DIST_URL}/SHASUMS256.txt"

	node_file=""
	if command -v xz >/dev/null 2>&1; then
		node_file=$(awk -v suffix="-\${node_platform}-\${node_arch}.tar.xz" '
			index($2, "node-v") == 1 && length($2) >= length(suffix) && substr($2, length($2) - length(suffix) + 1) == suffix { print $2; exit }
		' "\${shasums_path}")
	fi
	if [ -z "\${node_file}" ]; then
		node_file=$(awk -v suffix="-\${node_platform}-\${node_arch}.tar.gz" '
			index($2, "node-v") == 1 && length($2) >= length(suffix) && substr($2, length($2) - length(suffix) + 1) == suffix { print $2; exit }
		' "\${shasums_path}")
	fi
	[ -n "\${node_file}" ] || fail "未找到适用于 \${node_platform}-\${node_arch} 的 Node.js 安装包"

	expected_hash=$(awk -v file="\${node_file}" '$2 == file { print $1; exit }' "\${shasums_path}")
	[ -n "\${expected_hash}" ] || fail "无法在校验清单中找到 \${node_file} 的哈希值"

	archive_path="\${TMP_DIR}/\${node_file}"
	curl -fsSL "\${NODE_DIST_URL}/\${node_file}" -o "\${archive_path}" || fail "下载 Node.js 失败：\${NODE_DIST_URL}/\${node_file}"
	verify_sha256 "\${expected_hash}" "\${archive_path}"

	extract_dir="\${TMP_DIR}/node-extract"
	mkdir -p "\${extract_dir}" "\${BRIDGE_NODE_DIR}"
	tar -xf "\${archive_path}" -C "\${extract_dir}" || fail "解压 Node.js 失败"

	node_dir_name="\${node_file%.tar.xz}"
	node_dir_name="\${node_dir_name%.tar.gz}"
	[ -x "\${extract_dir}/\${node_dir_name}/bin/node" ] || fail "解压后的 Node.js 目录不完整"

	target_dir="\${BRIDGE_NODE_DIR}/\${node_dir_name}"
	rm -rf "\${target_dir}"
	mv "\${extract_dir}/\${node_dir_name}" "\${target_dir}"
	rm -f "\${BRIDGE_NODE_CURRENT}"
	ln -s "\${target_dir}" "\${BRIDGE_NODE_CURRENT}"

	prepend_path "\${BRIDGE_NODE_CURRENT}/bin"
	USED_MANAGED_NODE=1
	ensure_pi_node_link
	info "已安装 Node.js $("\${BRIDGE_NODE_CURRENT}/bin/node" --version)"
}

detect_pi() {
	node - <<'NODE'
const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync, realpathSync } = require("node:fs");
const { homedir } = require("node:os");
const { delimiter, dirname, join } = require("node:path");

const PACKAGE = "@earendil-works/pi-coding-agent";

function readPkg(dir) {
	try {
		return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	} catch {
		return undefined;
	}
}

function piAt(dir) {
	const m = readPkg(dir);
	return m && m.name === PACKAGE && typeof m.version === "string"
		? { dir, version: m.version }
		: undefined;
}

function packageOf(cmd) {
	let real;
	try {
		real = realpathSync(cmd);
	} catch {
		return undefined;
	}
	for (let dir = dirname(real); dir !== dirname(dir); dir = dirname(dir)) {
		const found = piAt(dir);
		if (found) return found;
	}
	const bin = dirname(real);
	const install = join(dirname(bin), "install");
	try {
		const version = readFileSync(join(install, "current-version"), "utf8").trim();
		const official = piAt(join(install, "releases", version, "node_modules", PACKAGE));
		if (official) return official;
	} catch {}
	return undefined;
}

const dirs = [];
for (const d of (process.env.PATH || "").split(delimiter)) {
	if (d) dirs.push(d);
}
const agentDir = (process.env.PI_CODING_AGENT_DIR || "").trim() || join(homedir(), ".pi", "agent");
dirs.push(join(agentDir, "bin"));

for (const dir of dirs) {
	const cmd = join(dir, "pi");
	if (!existsSync(cmd)) continue;
	const found = packageOf(cmd);
	if (found) {
		process.stdout.write(found.version + "\\t" + dir + "\\n");
		process.exit(0);
	}
}

for (const manager of ["npm", "pnpm"]) {
	try {
		const root = execFileSync(manager, ["root", "-g"], {
			encoding: "utf8",
			timeout: 3000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (!root) continue;
		const found = piAt(join(root, PACKAGE));
		if (found) {
			process.stdout.write(found.version + "\\t\\n");
			process.exit(0);
		}
	} catch {}
}
NODE
}

pi_version_is_supported() {
	node - "$1" <<'NODE'
const [core = "", pre] = (process.argv[2] || "").split("-", 2);
const [a = 0, b = 0, c = 0] = core.split(".").map(Number);
if (a > 0) process.exit(0);
if (a === 0 && b > 99) process.exit(0);
if (a === 0 && b === 99 && c >= 0 && pre === undefined) process.exit(0);
process.exit(1);
NODE
}

run_detached_command() {
	node - "$@" <<'NODE'
const { spawn } = require("node:child_process");
const [cmd, ...args] = process.argv.slice(2);
const child = spawn(cmd, args, {
	detached: true,
	stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on("error", (err) => {
	console.error(err.message);
	process.exit(1);
});
child.on("close", (code, signal) => {
	process.exit(code === null ? (signal ? 1 : 0) : code);
});
NODE
}

ensure_pi() {
	agent_dir="\${PI_CODING_AGENT_DIR:-\${HOME}/.pi/agent}"
	append_path "\${agent_dir}/bin"
	append_path "\${HOME}/.local/bin"

	pi_info=$(detect_pi || true)
	PI_VERSION=$(printf '%s' "\${pi_info}" | awk -F '\\t' '{ print $1 }')
	PI_BIN_DIR=$(printf '%s' "\${pi_info}" | awk -F '\\t' '{ print $2 }')

	if [ -n "\${PI_VERSION}" ] && pi_version_is_supported "\${PI_VERSION}"; then
		info "已检测到 Pi \${PI_VERSION}"
		return 0
	fi

	if [ -n "\${PI_VERSION}" ]; then
		info "本机 Pi 版本为 \${PI_VERSION}，正在升级到 0.99.0 或更高版本"
		if [ -n "\${PI_BIN_DIR}" ]; then
			prepend_path "\${PI_BIN_DIR}"
		fi
		run_detached_command pi update || fail "升级 Pi 失败，请手动运行 pi update 后重试"
	else
		info "正在安装 Pi"
		ensure_tmp_dir
		pi_installer="\${TMP_DIR}/pi-install.sh"
		curl -fsSL "\${PI_INSTALL_URL}" -o "\${pi_installer}" || fail "下载 Pi 安装脚本失败：\${PI_INSTALL_URL}"
		run_detached_command sh "\${pi_installer}" || fail "安装 Pi 失败"
	fi

	pi_info=$(detect_pi || true)
	PI_VERSION=$(printf '%s' "\${pi_info}" | awk -F '\\t' '{ print $1 }')
	PI_BIN_DIR=$(printf '%s' "\${pi_info}" | awk -F '\\t' '{ print $2 }')
	if [ -z "\${PI_VERSION}" ] || ! pi_version_is_supported "\${PI_VERSION}"; then
		fail "未能验证 Pi 0.99.0+ 安装结果，请检查上方输出后重试"
	fi
	if [ -n "\${PI_BIN_DIR}" ]; then
		prepend_path "\${PI_BIN_DIR}"
	fi
	info "已就绪 Pi \${PI_VERSION}"
}

shell_profile_file() {
	current_shell=$(basename "\${SHELL:-sh}")
	case "\${current_shell}" in
		fish) printf '%s/.config/fish/config.fish' "\${HOME}" ;;
		zsh) printf '%s/.zshrc' "\${ZDOTDIR:-\${HOME}}" ;;
		bash)
			if [ -f "\${HOME}/.bashrc" ]; then
				printf '%s/.bashrc' "\${HOME}"
			else
				printf '%s/.profile' "\${HOME}"
			fi
			;;
		*) printf '%s/.profile' "\${HOME}" ;;
	esac
}

add_dir_to_profile() {
	dir="$1"
	mode="$2"
	[ -n "\${dir}" ] || return 0

	profile=$(shell_profile_file)
	current_shell=$(basename "\${SHELL:-sh}")
	case "\${dir}" in
		"\${HOME}"/*) dir_expr="\\$HOME/\${dir#\${HOME}/}" ;;
		*) dir_expr="\${dir}" ;;
	esac

	if [ "\${current_shell}" = "fish" ]; then
		if [ "\${mode}" = "append" ]; then
			line="fish_add_path -a \\"\${dir_expr}\\""
		else
			line="fish_add_path \\"\${dir_expr}\\""
		fi
	else
		if [ "\${mode}" = "append" ]; then
			line="export PATH=\\"\\$PATH:\${dir_expr}\\""
		else
			line="export PATH=\\"\${dir_expr}:\\$PATH\\""
		fi
	fi

	if [ -f "\${profile}" ] && { grep -Fq "\${dir_expr}" "\${profile}" || grep -Fq "\${dir}" "\${profile}"; }; then
		return 0
	fi

	mkdir -p "$(dirname "\${profile}")"
	touch "\${profile}"
	printf '\\n# pi-bridge\\n%s\\n' "\${line}" >> "\${profile}"
}

install_bridge() {
	info "正在安装 pi-bridge"
	mkdir -p "\${BRIDGE_PREFIX}" "\${BRIDGE_BIN_DIR}"
	npm install -g --ignore-scripts --no-fund --no-audit --prefix "\${BRIDGE_PREFIX}" "\${PACKAGE_SPEC}" || fail "安装 pi-bridge 失败"

	main_js="\${BRIDGE_PREFIX}/lib/node_modules/@zgccrui/pi-bridge/main.js"
	[ -f "\${main_js}" ] || fail "安装不完整：未找到 \${main_js}"

	launcher_tmp="\${BRIDGE_LAUNCHER}.tmp.$$"
	cat >"\${launcher_tmp}" <<'EOF'
#!/bin/sh
bridge_home="\${HOME}/.pi-bridge"
if [ -x "\${bridge_home}/node/current/bin/node" ]; then
	PATH="\${bridge_home}/node/current/bin:\${PATH:-}"
	export PATH
	exec "\${bridge_home}/node/current/bin/node" "\${bridge_home}/prefix/lib/node_modules/@zgccrui/pi-bridge/main.js" "$@"
fi
exec node "\${bridge_home}/prefix/lib/node_modules/@zgccrui/pi-bridge/main.js" "$@"
EOF
	chmod 755 "\${launcher_tmp}"
	mv -f "\${launcher_tmp}" "\${BRIDGE_LAUNCHER}"

	prepend_path "\${BRIDGE_BIN_DIR}"
	add_dir_to_profile "\${BRIDGE_BIN_DIR}" prepend
	if [ -n "\${PI_BIN_DIR:-}" ] && ! path_contains "\${ORIG_PATH}" "\${PI_BIN_DIR}"; then
		add_dir_to_profile "\${PI_BIN_DIR}" prepend
	fi
	if [ "\${HAD_SYSTEM_NODE}" -eq 0 ] && [ "\${USED_MANAGED_NODE}" -eq 1 ]; then
		add_dir_to_profile "\${BRIDGE_NODE_CURRENT}/bin" append
	fi

	installed_version=$("\${BRIDGE_LAUNCHER}" --version) || fail "无法运行 pi-bridge，请检查上方输出"
	info "已安装 pi-bridge \${installed_version}"
}

main() {
	parse_args "$@"
	command -v curl >/dev/null 2>&1 || fail "缺少 curl 命令，请先安装 curl"
	command -v tar >/dev/null 2>&1 || fail "缺少 tar 命令，请先安装 tar"

	ensure_node
	ensure_pi
	install_bridge

	if [ -n "\${SERVER}" ]; then
		info "正在登录 pi-bridge 服务"
		if [ -n "\${DEVICE_NAME}" ]; then
			"\${BRIDGE_LAUNCHER}" login "\${SERVER}" "\${TOKEN}" --name "\${DEVICE_NAME}"
		else
			"\${BRIDGE_LAUNCHER}" login "\${SERVER}" "\${TOKEN}" </dev/null
		fi
		if [ "\${AUTO_UPDATE}" -eq 1 ]; then
			info "正在开启自动更新"
			"\${BRIDGE_LAUNCHER}" auto-update on
		fi
		if [ "\${RUN_MODE}" = "service" ]; then
			info "正在设置开机后自动在后台运行"
			"\${BRIDGE_LAUNCHER}" service install
		elif [ "\${RUN_MODE}" = "start" ]; then
			info "正在启动 pi-bridge"
			exec "\${BRIDGE_LAUNCHER}" start
		fi
	else
		printf '\\n安装完成。重新打开终端后，运行以下命令连接服务：\\n'
		printf '  pi-bridge login <服务地址> <密钥>\\n'
		printf '  pi-bridge service install\\n'
	fi
}

main "$@"
`;

/**
 * Windows 一键安装脚本（兼容 Windows PowerShell 5.1 与 PowerShell 7）。
 *
 * 内部测试与镜像覆盖环境变量：
 * - PI_BRIDGE_NODE_DIST_URL：Node.js 22 分发目录，默认 https://nodejs.org/dist/latest-v22.x
 * - PI_BRIDGE_PI_INSTALL_URL：Pi 官方安装脚本地址，默认 https://pi.dev/install.ps1
 * - PI_BRIDGE_PACKAGE_SPEC：pi-bridge 安装规格，默认 @zgccrui/pi-bridge
 */
export const INSTALL_PS1 = `$ErrorActionPreference = "Stop"

$NodeDistUrl = if ($env:PI_BRIDGE_NODE_DIST_URL) { $env:PI_BRIDGE_NODE_DIST_URL } else { "https://nodejs.org/dist/latest-v22.x" }
$PiInstallUrl = if ($env:PI_BRIDGE_PI_INSTALL_URL) { $env:PI_BRIDGE_PI_INSTALL_URL } else { "https://pi.dev/install.ps1" }
$PackageSpec = if ($env:PI_BRIDGE_PACKAGE_SPEC) { $env:PI_BRIDGE_PACKAGE_SPEC } else { "@zgccrui/pi-bridge" }

$UserProfileDir = [Environment]::GetFolderPath("UserProfile")
$BridgeHome = Join-Path $UserProfileDir ".pi-bridge"
$BridgeNodeDir = Join-Path $BridgeHome "node"
$BridgeNodeCurrent = Join-Path $BridgeNodeDir "current"
$BridgePrefix = Join-Path $BridgeHome "prefix"
$BridgeBinDir = Join-Path $BridgeHome "bin"
$BridgeLauncherCmd = Join-Path $BridgeBinDir "pi-bridge.cmd"

$HadSystemNode = [bool](Get-Command node -ErrorAction SilentlyContinue)
$UsedManagedNode = $false
$TmpDir = $null

$Server = ""
$Token = ""
$DeviceName = ""
$RunMode = ""
$AutoUpdate = $false

function Write-Info {
	param([string]$Message)
	Write-Host "==> $Message"
}

function Fail-Install {
	param([string]$Message)
	Write-Error $Message
	exit 1
}

function Write-Utf8NoBom {
	param([string]$Path, [string]$Content)
	$encoding = New-Object System.Text.UTF8Encoding $false
	[System.IO.File]::WriteAllText($Path, $Content, $encoding)
}

function Ensure-TmpDir {
	if (-not $script:TmpDir) {
		$script:TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("pi-bridge-install-" + $PID + "-" + [DateTime]::UtcNow.Ticks)
		New-Item -ItemType Directory -Force -Path $script:TmpDir | Out-Null
	}
}

function Remove-TmpDir {
	if ($script:TmpDir -and (Test-Path $script:TmpDir)) {
		Remove-Item $script:TmpDir -Recurse -Force -ErrorAction SilentlyContinue
	}
}

function Parse-InstallArgs {
	param([object[]]$RawArgs)
	$i = 0
	while ($i -lt $RawArgs.Count) {
		$arg = [string]$RawArgs[$i]
		switch ($arg) {
			"--server" {
				if (($i + 1) -ge $RawArgs.Count) { Fail-Install "--server 缺少参数值" }
				$script:Server = [string]$RawArgs[$i + 1]
				$i += 2
			}
			"--token" {
				if (($i + 1) -ge $RawArgs.Count) { Fail-Install "--token 缺少参数值" }
				$script:Token = [string]$RawArgs[$i + 1]
				$i += 2
			}
			"--name" {
				if (($i + 1) -ge $RawArgs.Count) { Fail-Install "--name 缺少参数值" }
				$script:DeviceName = [string]$RawArgs[$i + 1]
				$i += 2
			}
			"--service" {
				if ($script:RunMode -eq "start") { Fail-Install "--service 与 --start 不能同时使用" }
				$script:RunMode = "service"
				$i += 1
			}
			"--auto-update" {
				$script:AutoUpdate = $true
				$i += 1
			}
			"--start" {
				if ($script:RunMode -eq "service") { Fail-Install "--service 与 --start 不能同时使用" }
				$script:RunMode = "start"
				$i += 1
			}
			"-h" {
				Write-Host '用法：powershell -ExecutionPolicy Bypass -c "irm https://<服务地址>/install.ps1 | iex"'
				exit 0
			}
			"--help" {
				Write-Host '用法：powershell -ExecutionPolicy Bypass -c "irm https://<服务地址>/install.ps1 | iex"'
				exit 0
			}
			default {
				Fail-Install "未知参数：$arg"
			}
		}
	}

	if ($script:Server -and (-not $script:Token)) { Fail-Install "指定 --server 时必须同时指定 --token" }
	if ($script:Token -and (-not $script:Server)) { Fail-Install "指定 --token 时必须同时指定 --server" }
	if ($script:RunMode -and (-not $script:Server)) { Fail-Install "--$($script:RunMode) 需要同时指定 --server 和 --token" }
	if ($script:AutoUpdate -and ($script:RunMode -ne "service")) { Fail-Install "--auto-update 需要配合 --service 使用" }
}

function Get-UserEnvValue {
	param([string]$Key)
	$hkcu = Get-Item -Path "HKCU:"
	$sub = $hkcu.OpenSubKey("Environment")
	if (-not $sub) { return $null }
	return $sub.GetValue($Key, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
}

function Publish-UserEnvChange {
	if (-not ("PiBridgeWin32.NativeMethods" -as [Type])) {
		Add-Type -Namespace PiBridgeWin32 -Name NativeMethods -MemberDefinition @"
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern IntPtr SendMessageTimeout(
    IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
    uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
"@
	}
	$result = [UIntPtr]::Zero
	[PiBridgeWin32.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, "Environment", 2, 5000, [ref]$result) | Out-Null
}

function Set-UserPathEntry {
	param([string]$Directory, [switch]$Prepend)
	if (-not $Directory) { return }

	$hkcu = Get-Item -Path "HKCU:"
	$sub = $hkcu.OpenSubKey("Environment", $true)
	$rawPath = Get-UserEnvValue "Path"
	$entries = @()
	if ($rawPath) {
		$entries = $rawPath -split ";" | Where-Object { $_ -and ($_.TrimEnd("\\") -ine $Directory.TrimEnd("\\")) }
	}
	if ($Prepend) {
		$entries = @($Directory) + $entries
	} else {
		$entries = $entries + @($Directory)
	}
	$newValue = $entries -join ";"
	$kind = if ($newValue.Contains("%")) {
		[Microsoft.Win32.RegistryValueKind]::ExpandString
	} else {
		[Microsoft.Win32.RegistryValueKind]::String
	}
	$sub.SetValue("Path", $newValue, $kind)
	Publish-UserEnvChange

	Add-ProcessPathEntry $Directory -Prepend:$Prepend
}

function Add-ProcessPathEntry {
	param([string]$Directory, [switch]$Prepend)
	if (-not $Directory) { return }
	$entries = @()
	if ($env:PATH) {
		$entries = $env:PATH -split ";" | Where-Object { $_ -and ($_.TrimEnd("\\") -ine $Directory.TrimEnd("\\")) }
	}
	if ($Prepend) {
		$env:PATH = (@($Directory) + $entries) -join ";"
	} else {
		$env:PATH = ($entries + @($Directory)) -join ";"
	}
}

function Test-NodeSupported {
	param([string]$NodeExe)
	if (-not $NodeExe -or (-not (Test-Path $NodeExe -PathType Leaf))) { return $false }
	$saved = $ErrorActionPreference
	try {
		$ErrorActionPreference = "Continue"
		$ver = (& $NodeExe --version 2>$null)
		if ($LASTEXITCODE -ne 0 -or (-not $ver)) { return $false }
		$normalized = ([string]$ver).Trim().TrimStart("v")
		return ([version]$normalized) -ge ([version]"22.19.0")
	} catch {
		return $false
	} finally {
		$ErrorActionPreference = $saved
	}
}

function Find-NpmExecutable {
	$cmd = Get-Command npm.cmd, npm.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
	if ($cmd) { return $cmd.Source }
	return ""
}

function Get-WindowsArch {
	$arch = (Get-ItemProperty "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment").PROCESSOR_ARCHITECTURE
	if ($arch -eq "AMD64") { return "x64" }
	if ($arch -eq "ARM64") { return "arm64" }
	Fail-Install "暂不支持的 CPU 架构：$arch"
}

function Invoke-DownloadFile {
	param([string]$Url, [string]$OutFile)
	$curlExe = Get-Command curl.exe -ErrorAction SilentlyContinue
	if ($curlExe) {
		$saved = $ErrorActionPreference
		try {
			$ErrorActionPreference = "Continue"
			& $curlExe.Source -fsSL $Url -o $OutFile
			if ($LASTEXITCODE -eq 0) { return }
		} finally {
			$ErrorActionPreference = $saved
		}
	}
	Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $OutFile | Out-Null
}

function Ensure-PiNodeJunction {
	if (-not $env:LOCALAPPDATA) { return }
	$piNodeBase = Join-Path $env:LOCALAPPDATA "pi-node"
	$piNodeCurrent = Join-Path $piNodeBase "current"
	if (-not (Test-Path $piNodeCurrent)) {
		New-Item -ItemType Directory -Force -Path $piNodeBase | Out-Null
		$saved = $ErrorActionPreference
		try {
			$ErrorActionPreference = "Continue"
			& cmd.exe /c mklink /J $piNodeCurrent $BridgeNodeCurrent | Out-Null
		} finally {
			$ErrorActionPreference = $saved
		}
	}
}

function Ensure-Node {
	$existingNode = Get-Command node.exe, node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
	$existingNpm = Find-NpmExecutable
	if ($existingNode -and $existingNpm -and (Test-NodeSupported $existingNode.Source)) {
		$ver = (& $existingNode.Source --version).Trim()
		Write-Info "已检测到 Node.js $ver"
		return
	}

	$managedNodeExe = Join-Path $BridgeNodeCurrent "node.exe"
	$managedNpmCmd = Join-Path $BridgeNodeCurrent "npm.cmd"
	if ((Test-NodeSupported $managedNodeExe) -and (Test-Path $managedNpmCmd -PathType Leaf)) {
		Add-ProcessPathEntry $BridgeNodeCurrent -Prepend
		$script:UsedManagedNode = $true
		Ensure-PiNodeJunction
		$ver = (& $managedNodeExe --version).Trim()
		Write-Info "使用已安装的 Node.js $ver"
		return
	}

	$arch = Get-WindowsArch
	Ensure-TmpDir
	Write-Info "正在下载 Node.js 22（win-$arch）"

	$shasumsPath = Join-Path $script:TmpDir "SHASUMS256.txt"
	Invoke-DownloadFile "$NodeDistUrl/SHASUMS256.txt" $shasumsPath

	$nodeFile = Get-Content $shasumsPath | ForEach-Object {
		if ($_ -match "\\s+(node-v.+-win-$arch\\.zip)$") { $Matches[1] }
	} | Select-Object -First 1
	if (-not $nodeFile) { Fail-Install "未找到适用于 win-$arch 的 Node.js 安装包" }

	$escaped = [regex]::Escape($nodeFile)
	$hashLine = Get-Content $shasumsPath | Where-Object { $_ -match "^([a-fA-F0-9]+)\\s+$escaped$" } | Select-Object -First 1
	if (-not $hashLine) { Fail-Install "无法在校验清单中找到 $nodeFile 的哈希值" }
	$expectedHash = ([regex]::Match($hashLine, "^([a-fA-F0-9]+)")).Groups[1].Value.ToLowerInvariant()

	$zipPath = Join-Path $script:TmpDir $nodeFile
	Invoke-DownloadFile "$NodeDistUrl/$nodeFile" $zipPath

	$actualHash = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
	if ($actualHash -ne $expectedHash) {
		Fail-Install "Node.js 安装包校验失败（期望 $expectedHash，实际 $actualHash）"
	}

	$extractDir = Join-Path $script:TmpDir "node-extract"
	New-Item -ItemType Directory -Force -Path $extractDir, $BridgeNodeDir | Out-Null

	$systemTar = Join-Path $env:SystemRoot "System32\\tar.exe"
	if (Test-Path $systemTar -PathType Leaf) {
		& $systemTar -xf $zipPath -C $extractDir
		if ($LASTEXITCODE -ne 0) { Fail-Install "解压 Node.js 失败" }
	} else {
		Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
	}

	$extractedDir = Join-Path $extractDir ($nodeFile -replace "\\.zip$", "")
	if (-not (Test-Path (Join-Path $extractedDir "node.exe") -PathType Leaf)) {
		Fail-Install "解压后的 Node.js 目录不完整"
	}
	if (Test-Path $BridgeNodeCurrent) {
		Remove-Item $BridgeNodeCurrent -Recurse -Force
	}
	Move-Item $extractedDir $BridgeNodeCurrent -Force

	Add-ProcessPathEntry $BridgeNodeCurrent -Prepend
	$script:UsedManagedNode = $true
	Ensure-PiNodeJunction
	if (-not $script:HadSystemNode) {
		Set-UserPathEntry $BridgeNodeCurrent
	}
	$ver = (& $managedNodeExe --version).Trim()
	Write-Info "已安装 Node.js $ver"
}

function Detect-Pi {
	$detectScript = @'
const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync, realpathSync } = require("node:fs");
const { homedir } = require("node:os");
const { delimiter, dirname, join } = require("node:path");

const PACKAGE = "@earendil-works/pi-coding-agent";

function readPkg(dir) {
	try {
		return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	} catch {
		return undefined;
	}
}

function piAt(dir) {
	const m = readPkg(dir);
	return m && m.name === PACKAGE && typeof m.version === "string"
		? { dir, version: m.version }
		: undefined;
}

function packageOf(cmd) {
	let real;
	try {
		real = realpathSync(cmd);
	} catch {
		return undefined;
	}
	for (let dir = dirname(real); dir !== dirname(dir); dir = dirname(dir)) {
		const found = piAt(dir);
		if (found) return found;
	}
	const bin = dirname(real);
	const npmWin = piAt(join(bin, "node_modules", PACKAGE));
	if (npmWin) return npmWin;
	const install = join(dirname(bin), "install");
	try {
		const version = readFileSync(join(install, "current-version"), "utf8").trim();
		const official = piAt(join(install, "releases", version, "node_modules", PACKAGE));
		if (official) return official;
	} catch {}
	return undefined;
}

const dirs = [];
for (const d of (process.env.PATH || "").split(delimiter)) {
	if (d) dirs.push(d);
}
const agentDir = (process.env.PI_CODING_AGENT_DIR || "").trim() || join(homedir(), ".pi", "agent");
dirs.push(join(agentDir, "bin"));

for (const dir of dirs) {
	for (const name of ["pi.cmd", "pi.exe", "pi"]) {
		const cmd = join(dir, name);
		if (!existsSync(cmd)) continue;
		const found = packageOf(cmd);
		if (found) {
			process.stdout.write(found.version + "\\t" + dir + "\\n");
			process.exit(0);
		}
	}
}

for (const manager of ["npm", "pnpm"]) {
	try {
		const root = execFileSync(manager, ["root", "-g"], {
			encoding: "utf8",
			timeout: 3000,
			stdio: ["ignore", "pipe", "ignore"],
			shell: true,
		}).trim();
		if (!root) continue;
		const found = piAt(join(root, PACKAGE));
		if (found) {
			process.stdout.write(found.version + "\\t\\n");
			process.exit(0);
		}
	} catch {}
}
'@
	$saved = $ErrorActionPreference
	try {
		$ErrorActionPreference = "Continue"
		$raw = $detectScript | & node - 2>$null
		if ($LASTEXITCODE -ne 0 -or (-not $raw)) { return $null }
		$parts = ([string]$raw).Trim().Split([char]9)
		return [PSCustomObject]@{
			Version = $parts[0]
			BinDir = if ($parts.Length -gt 1) { $parts[1] } else { "" }
		}
	} finally {
		$ErrorActionPreference = $saved
	}
}

function Test-PiVersionSupported {
	param([string]$Version)
	if (-not $Version) { return $false }
	$split = $Version.Split("-", 2)
	$nums = $split[0].Split(".")
	$major = [int]$nums[0]
	$minor = if ($nums.Length -gt 1) { [int]$nums[1] } else { 0 }
	$patch = if ($nums.Length -gt 2) { [int]$nums[2] } else { 0 }
	if ($major -gt 0) { return $true }
	if ($major -eq 0 -and $minor -gt 99) { return $true }
	if ($major -eq 0 -and $minor -eq 99 -and $patch -ge 0 -and $split.Length -eq 1) { return $true }
	return $false
}

function Test-GitBashPresent {
	$agentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $UserProfileDir ".pi\\agent" }
	$settingsPath = Join-Path $agentDir "settings.json"
	if (Test-Path $settingsPath -PathType Leaf) {
		try {
			$settings = Get-Content $settingsPath -Raw | ConvertFrom-Json
			if ($settings -and $settings.shellPath -and (Test-Path $settings.shellPath -PathType Leaf)) { return $true }
		} catch {}
	}
	$candidates = @(
		(Join-Path $agentDir "win-git-bash\\bin\\bash.exe")
	)
	if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "Git\\bin\\bash.exe") }
	$pf86 = \${env:ProgramFiles(x86)}
	if ($pf86) { $candidates += (Join-Path $pf86 "Git\\bin\\bash.exe") }
	foreach ($candidate in $candidates) {
		if (Test-Path $candidate -PathType Leaf) { return $true }
	}
	return [bool](Get-Command bash.exe -ErrorAction SilentlyContinue)
}

function Ensure-Pi {
	$agentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $UserProfileDir ".pi\\agent" }
	$defaultPiBin = Join-Path $agentDir "bin"
	Add-ProcessPathEntry $defaultPiBin

	$pi = Detect-Pi
	if ($pi -and (Test-PiVersionSupported $pi.Version)) {
		if ($pi.BinDir) { Add-ProcessPathEntry $pi.BinDir -Prepend }
		Write-Info "已检测到 Pi $($pi.Version)"
		return
	}

	if ($pi) {
		Write-Info "本机 Pi 版本为 $($pi.Version)，正在升级到 0.99.0 或更高版本"
		if ($pi.BinDir) { Add-ProcessPathEntry $pi.BinDir -Prepend }
		$saved = $ErrorActionPreference
		try {
			$ErrorActionPreference = "Continue"
			& pi update
			if ($LASTEXITCODE -ne 0) { Fail-Install "升级 Pi 失败，请手动运行 pi update 后重试" }
		} finally {
			$ErrorActionPreference = $saved
		}
	} else {
		Write-Info "正在安装 Pi"
		Ensure-TmpDir
		$piInstaller = Join-Path $script:TmpDir "pi-install.ps1"
		Invoke-DownloadFile $PiInstallUrl $piInstaller
		Set-UserPathEntry $defaultPiBin

		$savedPath = $env:PATH
		if ($script:UsedManagedNode -and $env:LOCALAPPDATA) {
			$piNodeCurrent = Join-Path $env:LOCALAPPDATA "pi-node\\current"
			if (Test-Path (Join-Path $piNodeCurrent "node.exe") -PathType Leaf) {
				Add-ProcessPathEntry $piNodeCurrent -Prepend
			}
		}

		$saved = $ErrorActionPreference
		try {
			$ErrorActionPreference = "Continue"
			if (Test-GitBashPresent) {
				$null | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $piInstaller
			} else {
				& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $piInstaller
			}
			if ($LASTEXITCODE -ne 0) { Fail-Install "安装 Pi 失败" }
		} finally {
			$ErrorActionPreference = $saved
			$env:PATH = $savedPath
		}
	}

	Add-ProcessPathEntry $defaultPiBin -Prepend
	$pi = Detect-Pi
	if (-not $pi -or (-not (Test-PiVersionSupported $pi.Version))) {
		Fail-Install "未能验证 Pi 0.99.0+ 安装结果，请检查上方输出后重试"
	}
	if ($pi.BinDir) {
		Set-UserPathEntry $pi.BinDir
	}
	Write-Info "已就绪 Pi $($pi.Version)"
}

function Install-Bridge {
	Write-Info "正在安装 pi-bridge"
	New-Item -ItemType Directory -Force -Path $BridgePrefix, $BridgeBinDir | Out-Null

	$npmCmd = Find-NpmExecutable
	if (-not $npmCmd) { Fail-Install "未找到 npm，请检查 Node.js 安装" }

	$saved = $ErrorActionPreference
	try {
		$ErrorActionPreference = "Continue"
		& $npmCmd install -g --ignore-scripts --no-fund --no-audit --prefix $BridgePrefix $PackageSpec
		if ($LASTEXITCODE -ne 0) { Fail-Install "安装 pi-bridge 失败" }
	} finally {
		$ErrorActionPreference = $saved
	}

	$mainJs = Join-Path $BridgePrefix "node_modules\\@zgccrui\\pi-bridge\\main.js"
	if (-not (Test-Path $mainJs -PathType Leaf)) {
		Fail-Install "安装不完整：未找到 $mainJs"
	}

	$crlf = [char]13 + [char]10
	$lf = [char]10
	$cmdLines = @(
		"@ECHO off",
		"SETLOCAL",
		'SET "BRIDGE_HOME=%USERPROFILE%\\.pi-bridge"',
		'IF EXIST "%BRIDGE_HOME%\\node\\current\\node.exe" (',
		'  SET "PATH=%BRIDGE_HOME%\\node\\current;%PATH%"',
		'  "%BRIDGE_HOME%\\node\\current\\node.exe" "%BRIDGE_HOME%\\prefix\\node_modules\\@zgccrui\\pi-bridge\\main.js" %*',
		'  EXIT /B %ERRORLEVEL%',
		")",
		'node "%BRIDGE_HOME%\\prefix\\node_modules\\@zgccrui\\pi-bridge\\main.js" %*',
		'EXIT /B %ERRORLEVEL%'
	)
	Write-Utf8NoBom $BridgeLauncherCmd (($cmdLines -join $crlf) + $crlf)

	$shLines = @(
		"#!/bin/sh",
		'bridge_home="\${USERPROFILE:-$HOME}/.pi-bridge"',
		'if [ -x "\${bridge_home}/node/current/node.exe" ]; then',
		'  PATH="\${bridge_home}/node/current:\${PATH:-}"',
		'  export PATH',
		'  exec "\${bridge_home}/node/current/node.exe" "\${bridge_home}/prefix/node_modules/@zgccrui/pi-bridge/main.js" "$@"',
		"fi",
		'exec node "\${bridge_home}/prefix/node_modules/@zgccrui/pi-bridge/main.js" "$@"'
	)
	Write-Utf8NoBom (Join-Path $BridgeBinDir "pi-bridge") (($shLines -join $lf) + $lf)

	Set-UserPathEntry $BridgeBinDir -Prepend

	$saved = $ErrorActionPreference
	try {
		$ErrorActionPreference = "Continue"
		$version = (& $BridgeLauncherCmd --version).Trim()
		if ($LASTEXITCODE -ne 0) { Fail-Install "无法运行 pi-bridge，请检查上方输出" }
		Write-Info "已安装 pi-bridge $version"
	} finally {
		$ErrorActionPreference = $saved
	}
}

try {
	Parse-InstallArgs $args
	Ensure-Node
	Ensure-Pi
	Install-Bridge

	if ($script:Server) {
		Write-Info "正在登录 pi-bridge 服务"
		$saved = $ErrorActionPreference
		try {
			$ErrorActionPreference = "Continue"
			if ($script:DeviceName) {
				& $BridgeLauncherCmd login $script:Server $script:Token --name $script:DeviceName
			} else {
				$null | & $BridgeLauncherCmd login $script:Server $script:Token
			}
			if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

			if ($script:AutoUpdate) {
				Write-Info "正在开启自动更新"
				& $BridgeLauncherCmd auto-update on
				if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
			}

			if ($script:RunMode -eq "service") {
				Write-Info "正在设置开机后自动在后台运行"
				& $BridgeLauncherCmd service install
				if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
			} elseif ($script:RunMode -eq "start") {
				Write-Info "正在启动 pi-bridge"
				& $BridgeLauncherCmd start
				if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
			}
		} finally {
			$ErrorActionPreference = $saved
		}
	} else {
		Write-Host ""
		Write-Host "安装完成。重新打开终端后，运行以下命令连接服务："
		Write-Host "  pi-bridge login <服务地址> <密钥>"
		Write-Host "  pi-bridge service install"
	}
} finally {
	Remove-TmpDir
}
`;

export function handleInstallScript(
	request: Request,
	name: "install.sh" | "install.ps1",
): Response {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return notFound();
	}
	const body = name === "install.sh" ? INSTALL_SH : INSTALL_PS1;
	return new Response(request.method === "HEAD" ? null : body, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-cache",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

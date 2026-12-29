#!/bin/bash
# $1=方案；服务 A 启动时派生独立进程组的重装脚本，SIGTERM 后 1.5 秒退出
V=$1; L=$HOME/diag.log; : > $L; D=gui/$(id -u); P=$HOME/Library/LaunchAgents/tmp.diag.plist; mkdir -p $HOME/Library/LaunchAgents
cat > $HOME/reload.sh <<EOS
exec >>$L 2>&1
t(){ python3 -c 'import time;print("%.2f"%time.time())'; }
echo "\$(t) reload 开始 pid=\$\$ pgid=\$(ps -o pgid= -p \$\$)"
launchctl bootout $D/tmp.diag; echo "\$(t) bootout=\$?"
[ $V = wait ] && while launchctl print $D/tmp.diag >/dev/null 2>&1; do sleep 0.1; done
echo "\$(t) 准备 bootstrap"
launchctl bootstrap $D $P; echo "\$(t) bootstrap=\$?"
EOS
cat > $HOME/svc.mjs <<EOS
import {spawn} from "node:child_process"; import {appendFileSync,readFileSync} from "node:fs";
const L="$L"; const first=!readFileSync(L,"utf8").includes("服务启动"); appendFileSync(L,(Date.now()/1000).toFixed(2)+" 服务启动 "+process.pid+"\n");
if(first) spawn("/bin/sh",["$HOME/reload.sh"],{detached:true,stdio:"ignore"});
process.on("SIGTERM",()=>{appendFileSync(L,(Date.now()/1000).toFixed(2)+" SIGTERM\n");setTimeout(()=>process.exit(0),1500)}); setInterval(()=>{},1000);
EOS
cat > $P <<EOS
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>tmp.diag</string><key>ProgramArguments</key><array><string>$(which node)</string><string>$HOME/svc.mjs</string></array><key>RunAtLoad</key><true/></dict></plist>
EOS
launchctl bootstrap $D $P; sleep 12; echo "==== $V"; cat $L; launchctl bootout $D/tmp.diag 2>/dev/null; sleep 3; exit 0

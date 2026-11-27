# S0 环境报告

## 操作系统与架构

Ubuntu 22.04.5 LTS，`x86_64`。

```text
$ uname -a
Linux Vllm 6.8.0-136-generic #136-Ubuntu SMP PREEMPT_DYNAMIC Wed Jul  1 21:53:05 UTC 2026 x86_64 x86_64 x86_64 GNU/Linux
$ cat /etc/os-release
PRETTY_NAME="Ubuntu 22.04.5 LTS"
NAME="Ubuntu"
VERSION_ID="22.04"
VERSION="22.04.5 LTS (Jammy Jellyfish)"
VERSION_CODENAME=jammy
ID=ubuntu
ID_LIKE=debian
HOME_URL="https://www.ubuntu.com/"
SUPPORT_URL="https://help.ubuntu.com/"
BUG_REPORT_URL="https://bugs.launchpad.net/ubuntu/"
PRIVACY_POLICY_URL="https://www.ubuntu.com/legal/terms-and-policies/privacy-policy"
UBUNTU_CODENAME=jammy
```

## Node、npm 与 git

Node v25.9.0 支持直接运行可剥离类型的 TypeScript。npm 和 git 均可用。

```text
$ node --version
v25.9.0
$ npm --version
11.12.1
$ git --version
git version 2.34.1
$ node --input-type=module-typescript -e 'const value: number = 42; console.log(value)'
42
```

## GitHub 访问与 Codex 网络权限

可以从当前环境匿名读取仓库。已执行 `git ls-remote` 和克隆。推送权限待验证，当前进程未收到 `GITHUB_TOKEN`，按 S0 走本地流程。

```text
$ GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/Inori-KJT/dsh-review
6bc4b1846837b4c3c712f2b6212344876c8bd10a	HEAD
a296c60a7d1b42491cdf115edf09c2e8433b5b60	refs/heads/design-v2
6bc4b1846837b4c3c712f2b6212344876c8bd10a	refs/heads/main
```

```text
GITHUB_TOKEN=absent
```

## GitCode 访问

两个域名的根地址均返回 HTTP 200，这只验证了网络连通性。

```text
$ curl -sSI --max-time 10 https://gitcode.com | head -1
HTTP/1.1 200 OK
$ curl -sSI --max-time 10 https://api.gitcode.com | head -1
HTTP/1.1 200 OK
$ for url in https://gitcode.com https://api.gitcode.com; do curl -sSI --max-time 10 -o /dev/null -w '%{url_effective} HTTP=%{http_code} CONNECT=%{http_connect}\n' "$url"; done
https://gitcode.com/ HTTP=200 CONNECT=200
https://api.gitcode.com/ HTTP=200 CONNECT=200
```

## 代理设置

环境配置了大小写两组代理变量。以下输出在读取时已缩减到主机名，排除路径、端口和凭据。

```text
HTTPS_PROXY=172.17.0.1
HTTP_PROXY=172.17.0.1
NO_PROXY=<configured; exceptions omitted>
http_proxy=127.0.0.1
https_proxy=127.0.0.1
no_proxy=<configured; exceptions omitted>
```

## DSH

当前环境没有可直接运行的 DSH。PATH 和默认配置目录均未找到，`npx --no-install` 也未找到本地包。本步没有安装 DSH。

```text
$ which dsh
$ echo $?
1
$ ls ~/.dsh
ls: cannot access '/root/.dsh': No such file or directory
$ npx --no-install @deepseek-ai/dsh --version
npm error npx canceled due to missing packages and no YES option: ["@deepseek-ai/dsh@0.2.2-rc.5"]
npm error A complete log of this run can be found in: /root/.npm/_logs/2026-11-27T10_08_47_119Z-debug-0.log
```

## 磁盘

`/mnt/data` 可用约 12 TB。

```text
$ df -h /mnt/data
Filesystem      Size  Used Avail Use% Mounted on
/dev/vdb         16T  3.0T   12T  21% /mnt/data
```

## 后台进程

工具运行期间能启动和等待子进程。未实测当前会话结束后的存活行为，无法保证后台进程跨会话运行。常驻部署应使用有独立生命周期的宿主或进程管理器。

```text
$ ps -p 1 -o comm=
sleep
$ sleep 3 & child=$!; ps -p "$child" -o comm=; wait "$child"; printf 'exit=%s\n' "$?"
sleep
exit=0
```

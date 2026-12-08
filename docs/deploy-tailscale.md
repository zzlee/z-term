# 從 fresh clone 部署 z-term（Ubuntu、僅限 Tailscale）

這份流程適用於 Ubuntu 24.04 或更新版本。z-term 由一般帳號執行，只監聽 `127.0.0.1:7681`；遠端瀏覽器透過 **Tailscale Serve** 的 HTTPS 網址連入。無須 `sudo`、z-term token、Tailscale auth key 或路由器 port forwarding。第一次加入指定的 tailnet 時，仍須在瀏覽器登入 Tailscale；若該 tailnet 啟用了裝置審核，也須等管理員核准。

## 1. Clone 並重建

```bash
git clone https://github.com/zzlee/z-term.git
cd z-term
```

如果已有 Node.js 24 LTS、npm、Python 3、`make` 和 C++ 編譯器：

```bash
npm ci
```

`npm ci` 讀取 `package-lock.json`，並編譯 Linux 上的 `node-pty`。前端直接由 Node.js server 提供，沒有另外的前端 build 步驟。`package.json` 已允許目前鎖定版本的 `node-pty` 執行安裝腳本。

### 新機沒有 Node.js 或編譯工具

用 [Micromamba](https://mamba.readthedocs.io/en/latest/installation/micromamba-installation.html) 把工具裝進家目錄。以下指令適用於 x86-64 或 ARM64，使用 Bash，需要 `curl`、`tar` 和 `bzip2`：

```bash
mkdir -p "$HOME/.local/bin"
case "$(uname -m)" in
  x86_64) mamba_platform=linux-64 ;;
  aarch64) mamba_platform=linux-aarch64 ;;
esac
curl -fsSL "https://micro.mamba.pm/api/micromamba/$mamba_platform/latest" |
  tar -xj -C "$HOME/.local" bin/micromamba

export MAMBA_ROOT_PREFIX="$HOME/.local/share/micromamba"
eval "$("$HOME/.local/bin/micromamba" shell hook -s bash)"
micromamba create -y --override-channels -c conda-forge -n zterm \
  'nodejs=24' 'python=3.12' make cxx-compiler
micromamba activate zterm
npm_package_config_node_gyp_nodedir="$CONDA_PREFIX" npm ci
```

如果連 Git 都沒有，先完成上面步驟至 `micromamba activate zterm`，再執行 `micromamba install -n zterm -c conda-forge git`，回到 clone 步驟後再跑 `npm ci`（沿用上面的 `nodedir` 設定）。

新開終端時，重新設定 `MAMBA_ROOT_PREFIX`、載入 shell hook 並執行 `micromamba activate zterm`。可用 `node -e "require('node-pty')"` 確認原生模組能載入；若要執行完整的 `npm test`，也要有 `tmux`（可用 `micromamba install -n zterm -c conda-forge tmux`；部署本身不需要它）。

## 2. 限制 tailnet 存取權

在指定 tailnet 的管理介面啟用 **MagicDNS** 和 **HTTPS Certificates**。任何能開啟 z-term 的人都能以執行 z-term 的 Linux 帳號操作 shell。請只授權你信任的帳號，且不要把此節點分享給其他 tailnet。

例如，將以下片段合併進現有的 [tailnet 政策](https://tailscale.com/docs/features/access-control/grants)，把 `you@example.com` 換成你的 Tailscale 帳號：

```json
{
  "tagOwners": {
    "tag:z-term": ["you@example.com"]
  },
  "grants": [
    {
      "src": ["you@example.com"],
      "dst": ["tag:z-term"],
      "ip": ["tcp:7681"]
    }
  ]
}
```

規則會疊加。若原本另有 `*` 到 `*` 的全開規則，或其他規則也允許連到這台節點的 `7681`，須一併縮限，才能做到只讓指定帳號存取。

## 3. 啟動 z-term

在 clone 的目錄執行並保持程序運行：

```bash
upload_dir="${XDG_STATE_HOME:-$HOME/.local/state}/z-term/uploads"
install -d -m 700 "$upload_dir"
env -u ZTERM_TOKEN ZTERM_UPLOAD_DIR="$upload_dir" \
  node server.js --host 127.0.0.1 --port 7681
```

在另一個終端確認本機可連線、且只有 loopback 在監聽：

```bash
curl --fail --silent --show-error http://127.0.0.1:7681/api/sessions
ss -ltn '( sport = :7681 )'
```

`ss` 應列出 `127.0.0.1:7681`，不應列出 `0.0.0.0:7681`、`[::]:7681` 或區網 IP。

## 4. 透過 Tailscale Serve 提供 HTTPS

**若系統已有 Tailscale，且你的帳號可以直接執行 Serve：** 確認主機已加入指定的 tailnet，並在管理介面將節點加上 `tag:z-term`（若使用上面的政策範例）。確認該節點的 HTTPS `7681` 沒有其他服務後，執行：

```bash
tailscale serve --bg --https=7681 http://127.0.0.1:7681
tailscale serve status
```

**若沒有 Tailscale，或無權管理系統的 Tailscale：** 從 [Tailscale stable packages](https://pkgs.tailscale.com/stable/) 的 **Static binaries** 下載目前穩定版，依架構選 `amd64` 或 `arm64`。下面以 `1.106.4` 的 `amd64` 為例；請把 `dist` 換成下載檔名（去掉 `.tgz`）。

```bash
(
  set -e
  dist=tailscale_1.106.4_amd64
  url="https://pkgs.tailscale.com/stable/$dist.tgz"
  archive=$(mktemp)
  trap 'rm -f "$archive"' EXIT
  curl -fsSL "$url" -o "$archive"
  hash=$(curl -fsSL "$url.sha256")
  printf '%s  %s\n' "$hash" "$archive" | sha256sum --check
  mkdir -p "$HOME/.local/bin"
  tar -xzf "$archive" -C "$HOME/.local/bin" --strip-components=1 \
    "$dist/tailscale" "$dist/tailscaled"
)
```

啟動自己的 [userspace `tailscaled`](https://tailscale.com/kb/1112/userspace-networking)，它不需要 TUN 裝置或修改系統路由。保持這個程序運行：

```bash
ts_dir="$HOME/.local/state/z-term-tailscale"
install -d -m 700 "$ts_dir"
"$HOME/.local/bin/tailscaled" --tun=userspace-networking \
  --statedir="$ts_dir" --socket="$ts_dir/tailscaled.sock"
```

另開一個終端，設定一個在 tailnet 中容易辨識的主機名，例如 `zterm-laptop`。`up` 會印出登入網址；用瀏覽器登入**指定的 tailnet**。以下假設你已建立 `tag:z-term`，且登入帳號有權使用這個 tag。

```bash
ts_dir="$HOME/.local/state/z-term-tailscale"
ts() { "$HOME/.local/bin/tailscale" --socket="$ts_dir/tailscaled.sock" "$@"; }

ts up --hostname=zterm-laptop --accept-dns=false --netfilter-mode=off \
  --advertise-tags=tag:z-term
ts serve --bg --https=7681 http://127.0.0.1:7681
ts serve status
```

`--bg` 會把 Serve 設定儲存到 Tailscale 狀態目錄。重開機後，重新啟動 z-term 和原本的 Tailscale daemon（userspace 模式要沿用同一個狀態目錄）；不必每次重新登入或重新建立 Serve。這裡的指令是前景啟動流程，不會安裝開機服務。

## 5. 驗證只有 tailnet 內可用

1. 從已授權、已連上指定 tailnet 的裝置，開啟 `serve status` 顯示的 `https://<主機名>.<tailnet>.ts.net:7681/`。確認沒有 z-term token 提示，並實際在終端執行 `pwd`，驗證 WebSocket。
2. 用未連上該 tailnet 的另一台裝置，確認上述網址和 `http://<部署機的區網 IP>:7681` 都無法連入。如果有未授權的同 tailnet 裝置，也應確認它開不了 HTTPS 網址。
3. `serve status` 應顯示 `tailnet only`。此部署不使用 **Tailscale Funnel**，也不對公網或實體區網開放 HTTP/HTTPS port；Tailscale 自己可能使用 UDP 建立加密連線。

若要停止分享，對所用的 daemon 執行 `tailscale serve --https=7681 off`（userspace 模式用上面的 `ts serve --https=7681 off`）。

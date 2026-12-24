#!/usr/bin/env bash
set -euo pipefail

AGENT_USER="agent"
DATA_ROOT="/data"
SECRETS_DIR="${DATA_ROOT}/secrets"
DISPLAY_NUM="${DISPLAY:-:99}"
SCREEN_SIZE="${AGENT_PC_SCREEN_SIZE:-1440x900}"
ENABLE_VNC="${AGENT_PC_ENABLE_VNC:-1}"
VNC_PORT="${AGENT_PC_VNC_INTERNAL_PORT:-6080}"
VNC_USER="${AGENT_PC_VNC_USER:-admin}"
VNC_MAX_FPS="${AGENT_PC_VNC_MAX_FPS:-60}"
AUTO_OPEN_BROWSER="${AGENT_PC_AUTO_OPEN_BROWSER:-0}"
ALLOW_NO_AUTH="${AGENT_PC_ALLOW_NO_AUTH:-false}"

export HOME="${DATA_ROOT}/home"
export XDG_DATA_HOME="${DATA_ROOT}/xdg-data"
export XDG_STATE_HOME="${DATA_ROOT}/xdg-state"
export XDG_CACHE_HOME="${DATA_ROOT}/xdg-cache"
export EGO_LINUX_PROFILE="${DATA_ROOT}/profile"
export AGENT_PC_WORKSPACE="${DATA_ROOT}/workspace"
export EGO_LINUX_CHROME="/usr/local/bin/chromium-wrapper"
export EGO_LINUX_LOW_MEMORY_MB="${EGO_LINUX_LOW_MEMORY_MB:-0}"
export EGO_LINUX_WINDOW_BACKEND="x11"
export DISPLAY="${DISPLAY_NUM}"

# Accept both WxH and legacy WxHxD values cleanly.
GEOMETRY="${SCREEN_SIZE%x24}"
GEOMETRY="${GEOMETRY%x16}"

mkdir -p \
  "${HOME}" \
  "${XDG_DATA_HOME}" \
  "${XDG_STATE_HOME}" \
  "${XDG_CACHE_HOME}" \
  "${EGO_LINUX_PROFILE}" \
  "${AGENT_PC_WORKSPACE}" \
  "${SECRETS_DIR}" \
  /tmp/.X11-unix

chmod 1777 /tmp/.X11-unix

# Secrets directory stays root-only so unprivileged agent/pc_exec processes cannot read plaintext secrets.
chown root:root "${SECRETS_DIR}"
chmod 700 "${SECRETS_DIR}"

chown "${AGENT_USER}:${AGENT_USER}" \
  "${HOME}" \
  "${XDG_DATA_HOME}" \
  "${XDG_STATE_HOME}" \
  "${XDG_CACHE_HOME}" \
  "${EGO_LINUX_PROFILE}" \
  "${AGENT_PC_WORKSPACE}"

unset AGENT_PC_TOKEN_FD
# Resolve MCP Bearer token
MCP_TOKEN="${AGENT_PC_MCP_TOKEN:-}"
if [[ -z "${MCP_TOKEN}" && "${ALLOW_NO_AUTH}" != "true" ]]; then
  TOKEN_FILE="${SECRETS_DIR}/mcp-token"
  if [[ ! -s "${TOKEN_FILE}" ]]; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))" > "${TOKEN_FILE}"
    chmod 600 "${TOKEN_FILE}"
    echo "[agent-pc] Generated MCP Bearer token at ${TOKEN_FILE}"
  fi
  MCP_TOKEN="$(cat "${TOKEN_FILE}")"
  echo "[agent-pc] Read MCP token via: docker exec <container> cat ${TOKEN_FILE}"
fi

# Resolve KasmVNC credentials (HTTP Basic Auth, bcrypt-hashed in .kasmpasswd, plaintext kept root-only).
KASM_PASSWD_FILE="${HOME}/.kasmpasswd"
KASM_AUTH_ARGS=()
if [[ "${ENABLE_VNC}" != "0" ]]; then
  VNC_PASS="${AGENT_PC_VNC_PASSWORD:-}"
  if [[ -z "${VNC_PASS}" && "${ALLOW_NO_AUTH}" == "true" ]]; then
    echo "[agent-pc] WARNING: KasmVNC started without authentication (AGENT_PC_ALLOW_NO_AUTH=true)."
    KASM_AUTH_ARGS=(-disableBasicAuth -SecurityTypes None)
  else
    if [[ -z "${VNC_PASS}" ]]; then
      VNC_PASS_FILE="${SECRETS_DIR}/vnc-password"
      if [[ ! -s "${VNC_PASS_FILE}" ]]; then
        node -e "const c='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'; const b=require('node:crypto').randomBytes(14); process.stdout.write([...b].map(x=>c[x%c.length]).join(''))" > "${VNC_PASS_FILE}"
        chmod 600 "${VNC_PASS_FILE}"
        echo "[agent-pc] Generated KasmVNC password at ${VNC_PASS_FILE} (user: ${VNC_USER})"
      fi
      VNC_PASS="$(cat "${VNC_PASS_FILE}")"
      echo "[agent-pc] KasmVNC login user='${VNC_USER}', read password via: docker exec <container> cat ${VNC_PASS_FILE}"
    fi
    gosu agent rm -f "${KASM_PASSWD_FILE}"
    printf '%s\n%s\n' "${VNC_PASS}" "${VNC_PASS}" | gosu agent kasmvncpasswd -u "${VNC_USER}" -wo "${KASM_PASSWD_FILE}" >/dev/null
    gosu agent chmod 600 "${KASM_PASSWD_FILE}"
    # HTTP BasicAuth protects both web assets and WebSocket upgrade; inner RFB uses SecurityTypes None (KasmVNC standard).
    KASM_AUTH_ARGS=(-DisableBasicAuth 0 -KasmPasswordFile "${KASM_PASSWD_FILE}" -SecurityTypes None)
  fi
fi

unset AGENT_PC_MCP_TOKEN AGENT_PC_VNC_PASSWORD VNC_PASS

if [[ -n "${AGENT_PC_VPN_PROFILE:-}" ]]; then
  /usr/local/bin/agent-pc-vpn
fi

# Prepare user-owned files without root privileges, including on reused volumes.
gosu agent bash -eu <<'SETUP'
mkdir -p "${HOME}/.vnc" "${HOME}/.config/openbox"
# Clear stale Chromium singleton locks and previous-container PID/port state on container boot
# so a fresh PID namespace cannot collide with an old SingletonLock PID (keeps cookies/logins/spaces intact).
rm -rf \
  "${EGO_LINUX_PROFILE}/SingletonLock" \
  "${EGO_LINUX_PROFILE}/SingletonSocket" \
  "${EGO_LINUX_PROFILE}/SingletonCookie" \
  "${EGO_LINUX_PROFILE}/.browser-launch.lock" \
  "${XDG_STATE_HOME}/ego-lite-linux/browser.json" \
  "${XDG_STATE_HOME}/ego-lite-linux/spaces-server.json" \
  "${XDG_STATE_HOME}/ego-lite-linux/spaces-launch.lock"

# Seed Openbox config once so browser windows maximize cleanly inside KasmVNC's dynamic viewport.
OPENBOX_RC="${HOME}/.config/openbox/rc.xml"
if [[ ! -f "${OPENBOX_RC}" && -f /etc/xdg/openbox/rc.xml ]]; then
  cp /etc/xdg/openbox/rc.xml "${OPENBOX_RC}"
fi
if [[ -f "${OPENBOX_RC}" ]]; then
  node -e '
    const fs = require("node:fs");
    const file = process.argv[1];
    const original = fs.readFileSync(file, "utf8");
    let xml = original;
    const rule = `<application class="ego-lite-linux"><maximized>yes</maximized></application>`;
    xml = xml.replace(/<application class="(?:\*|ego-lite-linux)">\s*<maximized>yes<\/maximized>\s*<\/application>/, rule);
    if (!xml.includes(rule)) xml = xml.replace("</applications>", rule + "\n</applications>");
    xml = xml.replace("kfmclient openProfile filemanagement", "pcmanfm /data/workspace")
      .replace("<file>/var/lib/openbox/debian-menu.xml</file>", "");
    if (!xml.includes("key=\"C-A-t\"")) {
      xml = xml.replace("</keyboard>", `<keybind key="C-A-t"><action name="Execute"><command>x-terminal-emulator</command></action></keybind>\n</keyboard>`);
    }
    if (xml !== original) fs.writeFileSync(file, xml, "utf8");
  ' "${OPENBOX_RC}"
fi

# Seed clean initial Chromium preferences on first boot only (never overwrites user logins/settings).
DEFAULT_PREFS="${EGO_LINUX_PROFILE}/Default/Preferences"
if [[ ! -f "${DEFAULT_PREFS}" ]]; then
  mkdir -p "${EGO_LINUX_PROFILE}/Default"
  cat > "${DEFAULT_PREFS}" <<'EOF'
{
  "intl": {
    "accept_languages": "ko-KR,ko,en-US,en"
  },
  "browser": {
    "check_default_browser": false,
    "has_seen_welcome_page": true
  },
  "profile": {
    "exit_type": "Normal",
    "exited_cleanly": true
  }
}
EOF
fi

SETUP

# Start KasmVNC (single C++ X11 + WebP/JPEG WebSocket server on port 6080; native MIT-SHM with agent Chromium).
rm -f "/tmp/.X${DISPLAY_NUM#:}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM#:}"

if [[ "${ENABLE_VNC}" != "0" ]]; then
  (gosu "${AGENT_USER}" Xvnc "${DISPLAY_NUM}" \
    -geometry "${GEOMETRY}" \
    -depth 24 \
    -desktop "CoNAI Agent PC" \
    -interface 0.0.0.0 \
    -websocketPort "${VNC_PORT}" \
    -httpd /usr/share/kasmvnc/www \
    -rfbport 0 \
    -sslOnly 0 \
    -publicIP 127.0.0.1 \
    -BlacklistThreshold 1000 \
    -BlacklistTimeout 1 \
    -FrameRate "${VNC_MAX_FPS}" \
    -DynamicQualityMin 7 \
    -DynamicQualityMax 8 \
    -RectThreads 0 \
    -DetectScrolling 1 \
    -AcceptSetDesktopSize 1 \
    -AlwaysShared 1 \
    -PreferBandwidth 0 \
    "${KASM_AUTH_ARGS[@]}" \
    >/tmp/kasmvnc.log 2>&1 </dev/null &)
else
  (gosu "${AGENT_USER}" Xvnc "${DISPLAY_NUM}" \
    -geometry "${GEOMETRY}" \
    -depth 24 \
    -interface 127.0.0.1 \
    -rfbport 0 \
    -DisableBasicAuth 1 \
    -SecurityTypes None \
    >/tmp/kasmvnc.log 2>&1 </dev/null &)
fi

for _ in $(seq 1 50); do
  if [[ -S "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ]]; then
    break
  fi
  sleep 0.1
done

cd "${AGENT_PC_WORKSPACE}"
source /etc/profile.d/agent-pc.sh
gosu agent xsetroot -solid "#202938" >/dev/null 2>&1 || true
gosu agent openbox >/tmp/openbox.log 2>&1 </dev/null &
gosu agent tint2 -c /etc/xdg/tint2/agent-pc.tint2rc >/tmp/tint2.log 2>&1 </dev/null &
if [[ "${AUTO_OPEN_BROWSER}" == "1" ]]; then
  gosu agent sh -c 'ego-browser --open && ego-browser --spaces' >/tmp/ego-open.log 2>&1 </dev/null &
fi
if [[ -f /data/autostart.sh ]]; then
  gosu agent bash /data/autostart.sh >/tmp/autostart.log 2>&1 </dev/null &
fi

# Pass the MCP token via an unlinked here-string FD 3 (no child process, no env var, no disk path).
if [[ -n "${MCP_TOKEN}" ]]; then
  exec 3<<<"${MCP_TOKEN}"
  unset MCP_TOKEN
  export AGENT_PC_TOKEN_FD="3"
  exec gosu "${AGENT_USER}" node /opt/agent-pc/mcp-http-server.mjs
else
  unset MCP_TOKEN
  exec gosu "${AGENT_USER}" node /opt/agent-pc/mcp-http-server.mjs
fi

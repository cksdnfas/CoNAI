# Isolated Docker Agent PC: opencue/agenticbrowser (EGO browser) + Chromium + KasmVNC + Streamable HTTP MCP.
FROM node:24-bookworm-slim AS build

ARG AGENTICBROWSER_REPO=https://github.com/opencue/agenticbrowser.git
ARG AGENTICBROWSER_REF=9bdc394c6c3d778ce9e175d8c899db5ee4764735

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    git \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /src
RUN git init agenticbrowser \
  && cd agenticbrowser \
  && git remote add origin "${AGENTICBROWSER_REPO}" \
  && git fetch --depth 1 origin "${AGENTICBROWSER_REF}" \
  && git checkout --detach FETCH_HEAD

RUN cd /src/agenticbrowser/package/ego-browser-v2 \
  && CI=true npm ci --no-audit --no-fund \
  && CI=true npm run build \
  && rm -rf node_modules

RUN cd /src/agenticbrowser/package/ego-linux \
  && CI=true npm ci --omit=dev --ignore-scripts --no-audit --no-fund

WORKDIR /src/agent-pc
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim AS runtime

ARG TARGETARCH=amd64
ARG KASMVNC_VERSION=1.5.2
# Space-separated Debian packages to add, e.g. "firefox-esr ffmpeg libreoffice-calc".
ARG AGENT_PC_EXTRA_PACKAGES=""

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    chromium \
    curl \
    dbus-x11 \
    file \
    fonts-dejavu-core \
    fonts-noto-cjk \
    fonts-noto-color-emoji \
    git \
    gosu \
    iproute2 \
    iptables \
    jq \
    mousepad \
    openbox \
    openvpn \
    pcmanfm \
    python3 \
    python3-pip \
    python3-venv \
    scrot \
    tini \
    tint2 \
    unzip \
    wmctrl \
    wireguard-tools \
    x11-xserver-utils \
    xclip \
    xdotool \
    xterm \
    zip \
    ${AGENT_PC_EXTRA_PACKAGES} \
  && curl -fsSL -o /tmp/kasmvnc.deb \
    "https://github.com/kasmtech/KasmVNC/releases/download/v${KASMVNC_VERSION}/kasmvncserver_debian_bookworm_${KASMVNC_VERSION}_${TARGETARCH}.deb" \
  && apt-get install -y --no-install-recommends /tmp/kasmvnc.deb \
  && rm -f /tmp/kasmvnc.deb \
  && rm -rf /var/lib/apt/lists/* \
  && useradd -M -d /data/home -u 1001 -s /bin/bash agent \
  && mkdir -p /opt/agenticbrowser/package /opt/agenticbrowser/skills /opt/agent-pc /data

COPY --from=build /src/agenticbrowser/package/ego-browser-v2/package.json /opt/agenticbrowser/package/ego-browser-v2/package.json
COPY --from=build /src/agenticbrowser/package/ego-browser-v2/dist /opt/agenticbrowser/package/ego-browser-v2/dist
COPY --from=build /src/agenticbrowser/package/ego-v2-ext /opt/agenticbrowser/package/ego-v2-ext
COPY --from=build /src/agenticbrowser/package/ego-linux /opt/agenticbrowser/package/ego-linux
COPY --from=build /src/agenticbrowser/skills/ego-browser /opt/agenticbrowser/skills/ego-browser
COPY --from=build /src/agent-pc/node_modules /opt/agent-pc/node_modules
COPY --from=build /src/agent-pc/package.json /opt/agent-pc/package.json

# pip and npm -g install into the persistent home (/data/home), and login shells (pc_exec) find them there.
RUN printf '%s\n' \
    'export PIP_BREAK_SYSTEM_PACKAGES=1 PIP_USER=1 NPM_CONFIG_PREFIX="$HOME/.npm-global"' \
    'export PATH="$PATH:$HOME/.local/bin:$HOME/.npm-global/bin"' \
    > /etc/profile.d/agent-pc.sh

COPY pc-tools.mjs mcp-http-server.mjs /opt/agent-pc/
COPY chromium-wrapper.sh /usr/local/bin/chromium-wrapper
COPY entrypoint.sh /usr/local/bin/agent-pc-entrypoint
COPY vpn.sh /usr/local/bin/agent-pc-vpn
COPY menu.xml /etc/xdg/openbox/menu.xml
COPY ego-browser.desktop /usr/share/applications/ego-browser.desktop

RUN sed -e '/^launcher_item_app =/d' -e 's/^panel_size = .*/panel_size = 100% 42/' \
    -e 's/^launcher_padding = .*/launcher_padding = 8 6 10/' \
    -e 's/^launcher_icon_size = .*/launcher_icon_size = 28/' \
    -e 's/^clock_rclick_command = .*/clock_rclick_command =/' \
    /etc/xdg/tint2/tint2rc > /etc/xdg/tint2/agent-pc.tint2rc \
  && printf 'launcher_item_app = %s.desktop\n' ego-browser pcmanfm debian-xterm org.xfce.mousepad >> /etc/xdg/tint2/agent-pc.tint2rc \
  && printf '%s\n' 'XTerm*faceName: DejaVu Sans Mono' 'XTerm*faceSize: 11' \
    'XTerm*background: #151c28' 'XTerm*foreground: #e3ecf7' 'XTerm*internalBorder: 10' \
    | tee -a /etc/X11/app-defaults/XTerm | sed 's/^XTerm/UXTerm/' >> /etc/X11/app-defaults/UXTerm

RUN sed -i 's/\r$//' /usr/local/bin/chromium-wrapper /usr/local/bin/agent-pc-entrypoint /usr/local/bin/agent-pc-vpn \
  && chmod +x \
    /usr/local/bin/agent-pc-vpn \
    /usr/local/bin/chromium-wrapper \
    /usr/local/bin/agent-pc-entrypoint \
    /opt/agenticbrowser/package/ego-linux/bin/ego-browser.mjs \
    /opt/agenticbrowser/package/ego-linux/bin/ego-browser-mcp.mjs \
  && ln -sf /opt/agenticbrowser/package/ego-linux/bin/ego-browser.mjs /usr/local/bin/ego-browser \
  && ln -sf /opt/agenticbrowser/package/ego-linux/bin/ego-browser-mcp.mjs /usr/local/bin/ego-browser-mcp

ENV NODE_ENV=production \
    LANG=C.UTF-8 \
    DISPLAY=:99 \
    AGENT_PC_MCP_PORT=8080 \
    AGENT_PC_VNC_INTERNAL_PORT=6080 \
    AGENT_PC_VNC_USER=admin \
    AGENT_PC_WORKSPACE=/data/workspace \
    AGENT_PC_SCREEN_SIZE=1440x900 \
    AGENT_PC_BROWSER_LANG=ko-KR \
    AGENT_PC_AUTO_OPEN_BROWSER=0 \
    EGO_LINUX_CHROME=/usr/local/bin/chromium-wrapper \
    EGO_LINUX_LOW_MEMORY_MB=0 \
    EGO_LINUX_WINDOW_BACKEND=x11

EXPOSE 8080 6080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
  CMD curl -fsS http://127.0.0.1:8080/health >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/agent-pc-entrypoint"]

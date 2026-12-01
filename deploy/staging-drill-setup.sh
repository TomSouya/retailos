#!/usr/bin/env bash
# 本机 Docker「准 staging」初始化（非生产环境）
#
# 用途：在一台带 systemd 的 Ubuntu 容器里准备与 deploy/deploy.sh 匹配的运行环境：
#   - 系统用户 retailos（服务运行）/ deploy（SSH 发布）
#   - /opt/retailos/{releases,shared}，shared/.env
#   - systemd 单元 retailos.service（User=retailos，ExecStart=/usr/bin/node server/dist/main.js）
#   - deploy 用户免密执行 systemctl restart retailos
#   - sshd 公钥登录
#
# 前置：容器内已安装 openssh-server、sudo、curl、tar、Node 22（/usr/bin/node）。
# 本脚本以 root 在容器内执行，由 scripts/staging-up.sh 传入环境变量。

set -euo pipefail

: "${PII_ENCRYPTION_KEY:?需要 PII_ENCRYPTION_KEY}"
: "${JWT_SECRET:?需要 JWT_SECRET}"
: "${AUTHORIZED_KEY:?需要 AUTHORIZED_KEY（deploy 用户公钥）}"

DB_HOST="${DB_HOST:-host.docker.internal}"
DB_PORT="${DB_PORT:-3306}"
DB_USER="${DB_USER:-retailos}"
DB_PASSWORD="${DB_PASSWORD:?需要 DB_PASSWORD}"
DB_NAME="${DB_NAME:-retailos}"
PII_ENCRYPTION_OLD_KEYS="${PII_ENCRYPTION_OLD_KEYS:-}"

id -u retailos >/dev/null 2>&1 || useradd -r -M -s /usr/sbin/nologin retailos
id -u deploy >/dev/null 2>&1 || useradd -m -s /bin/bash deploy

mkdir -p /opt/retailos/releases /opt/retailos/shared

cat > /opt/retailos/shared/.env <<ENV
HOST=0.0.0.0
PORT=3000
DB_HOST=${DB_HOST}
DB_PORT=${DB_PORT}
DB_USER=${DB_USER}
DB_PASSWORD=${DB_PASSWORD}
DB_NAME=${DB_NAME}
DB_SYNCHRONIZE=false
DB_MIGRATIONS_RUN=true
JWT_SECRET=${JWT_SECRET}
PII_ENCRYPTION_KEY=${PII_ENCRYPTION_KEY}
PII_ENCRYPTION_OLD_KEYS=${PII_ENCRYPTION_OLD_KEYS}
LLM_PROVIDER=rule
ENV

chown -R deploy:retailos /opt/retailos
chmod 750 /opt/retailos/shared
chmod 640 /opt/retailos/shared/.env

cat > /etc/systemd/system/retailos.service <<'UNIT'
[Unit]
Description=RetailOS API server
After=network.target

[Service]
Type=simple
User=retailos
Group=retailos
WorkingDirectory=/opt/retailos/current
EnvironmentFile=/opt/retailos/shared/.env
ExecStart=/usr/bin/node server/dist/main.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=/opt/retailos

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable retailos >/dev/null 2>&1 || true

cat > /etc/sudoers.d/retailos-deploy <<'SUDO'
deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart retailos, /usr/bin/systemctl start retailos, /usr/bin/systemctl stop retailos, /usr/bin/systemctl status retailos, /usr/bin/systemctl is-active retailos
SUDO
chmod 440 /etc/sudoers.d/retailos-deploy

install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
printf '%s\n' "$AUTHORIZED_KEY" > /home/deploy/.ssh/authorized_keys
chown deploy:deploy /home/deploy/.ssh/authorized_keys
chmod 600 /home/deploy/.ssh/authorized_keys

sed -i 's/^#*PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
sed -i 's/^#*PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
systemctl enable ssh >/dev/null 2>&1 || true
systemctl restart ssh

echo "STAGING_SETUP_OK node=$(node -v) systemd=$(systemctl is-system-running || true)"

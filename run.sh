#!/bin/bash
cd /home/container/cyber-shepherd-site-main
mkdir -p ../scans ../patrol
perl -pi -e 's/reqHost === CANONICAL_HOST/true/' server.js
curl -LsSf https://astral.sh/uv/install.sh | sh
~/.local/bin/uv python install 3.12
~/.local/bin/uv run -p 3.12 python patrol.py &
while true; do ~/.local/bin/uv run -p 3.12 python scan.py --out ../scans; sleep 86400; done &
PORT=28369 DB_PATH=../data.db NODE_ENV=production SITE_ORIGIN=https://connectivity-test.go.altare.global ../node-v22.14.0-linux-x64/bin/node server.js

#!/bin/bash
cd /home/container/cyber-shepherd-site-main
mkdir -p ../scans ../patrol ../model
perl -pi -e 's/reqHost === CANONICAL_HOST/true/' server.js
curl -LsSf https://astral.sh/uv/install.sh | sh
~/.local/bin/uv python install 3.12
~/.local/bin/uv run -p 3.12 python patrol.py &
while true; do ~/.local/bin/uv run -p 3.12 python scan.py --out ../scans; sleep 86400; done &
if [ ! -f ../model/v13437 ]; then touch ../model/v13437; curl -LsSf -o ../model/llama.tar.gz https://github.com/ggml-org/llama.cpp/releases/download/b13437/llama-b13437-bin-ubuntu-x64.tar.gz && tar xzf ../model/llama.tar.gz -C ../model --strip-components=1; fi
if [ ! -f ../model/qwen.gguf ]; then curl -LsSf -o ../model/qwen.gguf https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q4_K_M.gguf; fi
../model/llama-server -m ../model/qwen.gguf --host 127.0.0.1 --port 8081 -c 8192 -t 2 &
PORT=28369 DB_PATH=../data.db NODE_ENV=production SITE_ORIGIN=https://connectivity-test.go.altare.global ../node-v22.14.0-linux-x64/bin/node server.js

#!/usr/bin/env bash
set -euo pipefail
VISION_ROOT="${BOT_SEO_VISION_ROOT:-/home/marat_admin/bot-seo-vision}"
VISION_RUNTIME="${BOT_SEO_VISION_RUNTIME:-/home/marat_admin/ai-stack/inference/llama.cpp/build-pr27742/bin/llama-server}"
exec "$VISION_RUNTIME" \
  --model "$VISION_ROOT/models/Qwen3VL-8B-Instruct-Q4_K_M.gguf" \
  --mmproj "$VISION_ROOT/models/mmproj-Qwen3VL-8B-Instruct-Q8_0.gguf" \
  --alias qwen3-vl:8b-instruct --host 127.0.0.1 --port 11435 \
  --ctx-size 4096 --parallel 1 --n-gpu-layers 99 --threads 4 --jinja --no-webui \
  --image-min-tokens 1024 --image-max-tokens 2048 --cors-origins localhost --no-cors-credentials

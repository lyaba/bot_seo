# DGX vision service

Separate user service for the Google runner. Confirmed host: DGX Spark, ARM64, NVIDIA GB10. Existing AI services remain separate.

- Model: [official Qwen3-VL-8B-Instruct GGUF](https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF), Q4_K_M weights and Q8_0 multimodal projector.
- Model directory: `/home/marat_admin/bot-seo-vision/models`.
- User unit: `bot-seo-vision.service`, enabled for the user's session.
- API: OpenAI-compatible llama.cpp, `http://127.0.0.1:11435`.
- Model alias: `qwen3-vl:8b-instruct`.
- Existing runtime reused read-only: `/home/marat_admin/ai-stack/inference/llama.cpp/build-pr27742/bin/llama-server`.
- Dedicated process, one request slot, context 4096, image tokens 1024–2048, memory limit 16 GiB, CPU quota 400%. GPU memory is shared with other processes; it is not a reservation.

The downloader obtains official public model metadata, downloads range-checked parts with 12 workers, and verifies each complete model's official SHA256 before replacing the destination. Python 3.11+ is required. It can resume completed parts.

To reproduce on this DGX, copy the three deployment files to `/home/marat_admin/bot-seo-vision/`, then run there:

```bash
python3 download_model.py
mkdir -p ~/.config/systemd/user
cp bot-seo-vision.service ~/.config/systemd/user/
chmod 700 start-server.sh
systemctl --user daemon-reload
systemctl --user enable --now bot-seo-vision.service
```

Check or stop only this service:

```bash
systemctl --user status bot-seo-vision.service
journalctl --user -u bot-seo-vision.service -n 30 --no-pager
systemctl --user stop bot-seo-vision.service
```

The API is bound to loopback with localhost-only CORS. For a bot on Mac, `google-vision.js` can establish an SSH tunnel using the configured `sshHost` and existing SSH key access. No passwords are included in these files. Configure the bot using the ignored `config/google-vision.json`, based on its example file.

The bot uses the full grid together with an individual cropped tile for each unselected cell by default, caches certain unchanged-image classifications, and uses schema-constrained JSON answers. It waits for stable/loading-complete images, checks for changed images before acting, and confirms click results. Screenshots stay in memory and are sent only to the configured server. A failed or uncertain answer returns manual control. Actual Google CAPTCHA success is not guaranteed by model installation or synthetic test results.

Validation performed: official SHA256 checks; model API and GPU availability; known 3×3 image classified as cells 1,5,9; complete synthetic browser grid selection → verification → results page using the actual DGX model. No production Google CAPTCHA was used for these checks.

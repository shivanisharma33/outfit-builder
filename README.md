# VELL studio + personal AI try-on

VELL has two parts:

| Part | What | Needs |
|---|---|---|
| `index.html`, `tryon.js`, `tryon.css` | The studio and the try-on screen (static files) | A browser |
| `api/` | The `/api/tryon/*` API. Runs as Vercel functions, or locally through `server.mjs` | Node.js 20.12+, no packages |
| `tryon-service/` | Python FastAPI service running **FASHN VTON v1.5**, the open-source try-on model (Apache-2.0) | Python 3.10+, PyTorch, an **NVIDIA GPU with about 8 GB of VRAM** |

There is no paid API and no API key. The browser only talks to the `/api/tryon/*` API. Node calls the Python service over an internal HTTP request and polls for the result, so slow inference never blocks Node.

```
browser ──multipart──▶ api/ (Vercel or server.mjs) ──multipart──▶ tryon-service/app.py ──▶ FASHN VTON v1.5 (GPU)
        ◀─ status/result ─                         ◀─ job status / PNG ─
```

## Hardware

- **GPU:** an NVIDIA card with CUDA and about 8 GB of VRAM or more. For example: RTX 3060 12 GB, RTX 3070/4060 Ti/4070 or better, or cloud T4/L4/A10/A100. Per the model card, it takes about 5 s per image on an H100. Expect tens of seconds on consumer cards. Ampere and newer GPUs (RTX 30xx/40xx) use bfloat16. Older GPUs run in float32, which needs more memory.
- **CPU:** the code supports it, but it is impractical. The model has ~1 billion parameters and runs 30 denoising steps with guidance, so a laptop CPU takes hours per image. The service refuses to start on CPU unless you set `VTON_ALLOW_CPU=1`.
- **Disk:** about 6 GB in total: CUDA PyTorch about 2.5 GB, model weights about 1.94 GB, pose and human-parser models about 0.5 GB, other packages.
- **Output:** 576×864, the model's native resolution.

## Run locally (GPU machine)

```powershell
# 1. Install the AI service (once). Creates tryon-service\.venv and downloads the weights.
cd tryon-service
.\setup.ps1                 # Linux: ./setup.sh

# 2. Start the AI service (keep this window open)
.venv\Scripts\python app.py # Linux: .venv/bin/python app.py
#    It prints "model ready" once loaded (about a minute).

# 3. In a second terminal, from the project folder:
node server.mjs
```

Open http://localhost:5173 and click **TRY ON ME**, or go to http://localhost:5173/#try-on.

### On a machine without an NVIDIA GPU

```powershell
cd tryon-service
.\setup.ps1 -ApiOnly        # API layer only, no PyTorch or model
.venv\Scripts\python app.py
```

The service starts and reports that no CUDA GPU was found. The try-on screen shows that reason instead of pretending to work. `.\setup.ps1 -Cpu` installs the CPU build. It then runs with `VTON_ALLOW_CPU=1`, but expect hours per image.

## Model download

`tryon-service/download_weights.py` (run by the setup scripts) downloads these official files:

| File | Source |
|---|---|
| `weights/model.safetensors` (1.94 GB) | https://huggingface.co/fashn-ai/fashn-vton-1.5 |
| `weights/dwpose/yolox_l.onnx`, `weights/dwpose/dw-ll_ucoco_384.onnx` | https://huggingface.co/fashn-ai/DWPose |
| FASHN human parser (~244 MB) | Hugging Face cache (`HF_HOME`) |

The model package itself installs from https://github.com/fashn-AI/fashn-vton-1.5 (`pip install git+https://github.com/fashn-AI/fashn-vton-1.5.git`).

## Outfit types

The model supports exactly three categories, plus one experimental path in VELL:

| VELL choice | Model category | Examples |
|---|---|---|
| Top | `tops` | shirts, kurtis, blouses, blazers, jackets |
| Bottom | `bottoms` | trousers, skirts, shorts |
| Full-body | `one-pieces` | dresses, jumpsuits |
| Saree *(experimental)* | `one-pieces` | The model has no saree category and its docs don't cover draped garments. Results are labelled experimental. |

**Outfit photo type** tells the model whether the outfit photo shows the garment worn by a person (`model`) or on its own (`flat-lay`).

The **styling note** is not sent to the model. FASHN VTON v1.5 takes no text input.

## Deploy the website to Vercel

Vercel hosts the studio and the `/api/tryon/*` functions. It **cannot** run the AI model: the model needs PyTorch and an NVIDIA GPU (several GB), far above Vercel's 500 MB function limit and with no GPU. `.vercelignore` therefore leaves `tryon-service/` out of the deployment.

1. Import the GitHub repo in Vercel. **Root Directory must be the repo root (empty), not `tryon-service`.** Framework preset: **Other**. Leave Build Command and Output Directory unset: `vercel.json` runs `build.mjs`, which copies the site into `dist/`.
2. Deploy. The studio works straight away. The try-on screen says AI try-on is not connected until step 3.
3. Run `tryon-service/` on a GPU server (next section) reachable over **HTTPS**, then in Vercel → Project → Settings → Environment Variables add:
   - `TRYON_SERVICE_URL` = `https://<your-gpu-service>`
   - `TRYON_SERVICE_TOKEN` = a long random secret, the same one the service uses
   Redeploy after adding them.

Vercel limits a request to 4.5 MB, so the browser resizes each photo to at most 1536 px before upload (the model works at 576×864 anyway).

## Deploy the AI service to a GPU server

The AI service runs on the GPU machine. The website (Vercel or `server.mjs`) can run anywhere.

```bash
# On the GPU host
cd tryon-service
docker build -t vell-tryon .
docker run -d --gpus all -p 127.0.0.1:8001:8001 \
  -e TRYON_SERVICE_TOKEN=<long-random-secret> \
  -v vell-weights:/app/weights -v vell-hf:/root/.cache/huggingface vell-tryon
```

Then, in VELL's `.env` (or Vercel's environment variables):

```
TRYON_SERVICE_URL=http://<gpu-host-private-address>:8001
TRYON_SERVICE_TOKEN=<same secret>
```

Keep port 8001 on a private network or a VPN. If it must cross the internet, put it behind HTTPS and keep the token. The service refuses to listen on a non-local address without a token.

**Testing on a free notebook GPU** (Google Colab or Kaggle, T4 16 GB): upload `tryon-service/`, run `pip install -r requirements.txt`, `python download_weights.py`, then `TRYON_SERVICE_TOKEN=<secret> python app.py`. Expose port 8001 with a tunnel such as `cloudflared tunnel --url http://localhost:8001`. Set `TRYON_SERVICE_URL` to the tunnel's https address and set the same token in VELL's `.env`. Free notebook GPUs are limited and can disconnect, so use them for testing, not production. Photos sent there are processed on that provider's machines.

## API

| | |
|---|---|
| `GET /api/tryon/config` | `{ available, status, reason, device, gpu, vram_gb }` from the AI service |
| `POST /api/tryon/generate` | multipart: `person`, `garment` (images), `category` (`tops\|bottoms\|one-pieces\|saree`), `photoType` (`model\|flat-lay`). Returns `202 { jobId }` |
| `GET /api/tryon/status/:jobId` | `{ status: queued\|processing\|completed\|failed, image?, experimental?, error?, code? }` |

Errors are `{ error, code }`. Codes include `service_down`, `service_auth`, `model_unavailable`, `model_loading`, `bad_category`, `unsupported_type`, `too_large`, `too_small`, `missing_image`, `busy`, `gpu_oom`, `generation_failed`, `not_found`.

## Privacy and security

- The Python service binds to 127.0.0.1 by default, has no public docs or OpenAPI pages, and checks a bearer token when `TRYON_SERVICE_TOKEN` is set.
- Uploads are limited to 10 MB. Both Node and Python check the real image type from the file contents. Python also rejects images over 40 MP and images under 256 px.
- Photos are decoded **in memory only** and are never written to disk, so there are no temp files to clean up. Input images are dropped as soon as inference finishes. A result is deleted 60 s after it is fetched, or after 15 minutes if never fetched.
- Before going public, add user authentication and rate limiting, and serve over HTTPS.

"""VELL try-on service.

Runs the open-source FASHN VTON v1.5 model (Apache-2.0, https://github.com/fashn-AI/fashn-vton-1.5)
behind a small authenticated job API. The VELL Node server is its only client.

    GET  /health          model / hardware state
    POST /jobs            multipart: person_image, garment_image, category, garment_photo_type, seed
    GET  /jobs/{job_id}   queued | processing | completed (PNG as base64) | failed

Privacy: uploads are decoded in memory and never written to disk. Input images are dropped as soon as
inference finishes; a finished result is deleted after it has been fetched (or after RESULT_TTL).
"""

from __future__ import annotations

import base64
import hmac
import io
import logging
import os
import queue
import threading
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Optional

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from PIL import Image, ImageOps, UnidentifiedImageError

HERE = os.path.dirname(os.path.abspath(__file__))


def _load_env_file(path: str) -> None:
    """Minimal .env reader (KEY=VALUE lines). Real environment variables win."""
    if not os.path.isfile(path):
        return
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


_load_env_file(os.path.join(HERE, ".env"))

WEIGHTS_DIR = os.environ.get("VTON_WEIGHTS_DIR", os.path.join(HERE, "weights"))
SERVICE_TOKEN = os.environ.get("TRYON_SERVICE_TOKEN", "")
HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8001"))
ALLOW_CPU = os.environ.get("VTON_ALLOW_CPU", "0") == "1"
MIN_VRAM_GB = float(os.environ.get("VTON_MIN_VRAM_GB", "8"))
NUM_TIMESTEPS = int(os.environ.get("VTON_NUM_TIMESTEPS", "30"))  # 20 fast · 30 balanced · 50 quality
MAX_UPLOAD_BYTES = 10 * 1024 * 1024
MIN_SIDE = 256
MAX_QUEUE = 8
RESULT_TTL = 15 * 60
Image.MAX_IMAGE_PIXELS = 40_000_000  # refuse decompression bombs

# The model's own categories. "saree" is not a model category: it is routed to "one-pieces"
# and every result is flagged experimental, because draped garments are untested with this model.
MODEL_CATEGORIES = {"tops", "bottoms", "one-pieces"}
EXPERIMENTAL_CATEGORIES = {"saree": "one-pieces"}
PHOTO_TYPES = {"model", "flat-lay"}
REQUIRED_WEIGHTS = ["model.safetensors", os.path.join("dwpose", "yolox_l.onnx"), os.path.join("dwpose", "dw-ll_ucoco_384.onnx")]

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("vell-tryon")


def fail(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code, "message": message})


# --------------------------------------------------------------------------- model engine
class Engine:
    """Checks the hardware, then loads the pipeline once. State is reported by /health."""

    def __init__(self) -> None:
        self.state = "starting"  # starting | loading | ready | unavailable | error
        self.reason = ""
        self.device: Optional[str] = None
        self.gpu: Optional[str] = None
        self.vram_gb: Optional[float] = None
        self.pipeline = None

    def _unavailable(self, reason: str) -> None:
        self.state, self.reason = "unavailable", reason
        log.warning("model unavailable: %s", reason)

    def load(self) -> None:
        try:
            import torch
        except ImportError:
            import shutil

            if shutil.which("nvidia-smi") is None and not ALLOW_CPU:
                return self._unavailable(
                    "No NVIDIA (CUDA) GPU was found on this machine, and PyTorch is not installed. "
                    "FASHN VTON v1.5 needs a GPU with about 8 GB of VRAM. Run the try-on service on a GPU machine."
                )
            return self._unavailable("PyTorch is not installed in the try-on service. Run its setup script.")

        if torch.cuda.is_available():
            props = torch.cuda.get_device_properties(0)
            self.gpu, self.vram_gb = props.name, round(props.total_memory / 1024**3, 1)
            if self.vram_gb < MIN_VRAM_GB:
                return self._unavailable(
                    f"The GPU ({self.gpu}, {self.vram_gb} GB) has less than the ~{MIN_VRAM_GB:g} GB of VRAM FASHN VTON v1.5 needs."
                )
            self.device = "cuda"
        elif ALLOW_CPU:
            self.device = "cpu"
            log.warning("running on CPU (VTON_ALLOW_CPU=1): expect very long generation times")
        else:
            return self._unavailable(
                "No NVIDIA (CUDA) GPU was found. FASHN VTON v1.5 needs a GPU with about 8 GB of VRAM. "
                "Run the service on a GPU machine, or set VTON_ALLOW_CPU=1 to force CPU (extremely slow)."
            )

        try:
            from fashn_vton import TryOnPipeline
        except ImportError:
            return self._unavailable("The fashn-vton package is not installed in the try-on service. Run its setup script.")

        missing = [w for w in REQUIRED_WEIGHTS if not os.path.isfile(os.path.join(WEIGHTS_DIR, w))]
        if missing:
            return self._unavailable(f"Model weights are missing ({', '.join(missing)}). Run: python download_weights.py")

        self.state = "loading"
        started = time.time()
        log.info("loading FASHN VTON v1.5 on %s%s", self.device, f" ({self.gpu}, {self.vram_gb} GB)" if self.gpu else "")
        try:
            self.pipeline = TryOnPipeline(weights_dir=WEIGHTS_DIR, device=self.device)
        except Exception as exc:  # noqa: BLE001 - report any load failure
            log.exception("model failed to load")
            self.state, self.reason = "error", f"The model failed to load ({type(exc).__name__}). See the try-on service log."
            return
        self.state, self.reason = "ready", ""
        log.info("model ready in %.1fs", time.time() - started)


engine = Engine()


# --------------------------------------------------------------------------- jobs
@dataclass
class Job:
    id: str
    person: Optional[Image.Image]
    garment: Optional[Image.Image]
    category: str
    model_category: str
    photo_type: str
    seed: int
    experimental: bool
    created: float
    status: str = "queued"  # queued | processing | completed | failed
    started: Optional[float] = None
    finished: Optional[float] = None
    delivered: Optional[float] = None
    error: Optional[dict] = None
    png: Optional[bytes] = None


jobs: dict[str, Job] = {}
jobs_lock = threading.Lock()
work: "queue.Queue[str]" = queue.Queue()


def run_job(job: Job) -> None:
    job.status, job.started = "processing", time.time()
    log.info("job %s: %s (%s) on %s", job.id, job.model_category, job.photo_type, engine.device)
    try:
        result = engine.pipeline(
            person_image=job.person,
            garment_image=job.garment,
            category=job.model_category,
            garment_photo_type=job.photo_type,
            num_timesteps=NUM_TIMESTEPS,
            seed=job.seed,
        )
        buf = io.BytesIO()
        result.images[0].save(buf, format="PNG")
        job.png, job.status = buf.getvalue(), "completed"
        log.info("job %s completed in %.1fs", job.id, time.time() - job.started)
    except Exception as exc:  # noqa: BLE001
        job.status = "failed"
        if "out of memory" in str(exc).lower():
            job.error = {"code": "gpu_oom", "message": "The GPU ran out of memory. Try again, or use a GPU with more VRAM."}
        else:
            job.error = {"code": "generation_failed", "message": "The AI could not generate this try-on. Try a clearer photo or a different outfit image."}
        log.exception("job %s failed", job.id)
    finally:
        job.finished = time.time()
        job.person = job.garment = None  # drop the user's photos as soon as possible
        if engine.device == "cuda":
            import torch

            torch.cuda.empty_cache()


def worker() -> None:
    """One job at a time: the GPU is the bottleneck, and this keeps memory predictable."""
    while True:
        job_id = work.get()
        with jobs_lock:
            job = jobs.get(job_id)
        if job is not None:
            run_job(job)


def janitor() -> None:
    while True:
        time.sleep(30)
        now = time.time()
        with jobs_lock:
            for jid, job in list(jobs.items()):
                delivered_long_ago = job.delivered and now - job.delivered > 60
                unclaimed = job.finished and now - job.finished > RESULT_TTL
                abandoned = job.status == "queued" and now - job.created > 6 * 3600
                if delivered_long_ago or unclaimed or abandoned:
                    del jobs[jid]


# --------------------------------------------------------------------------- validation
def read_image(upload: UploadFile, label: str) -> Image.Image:
    data = upload.file.read(MAX_UPLOAD_BYTES + 1)
    if not data:
        raise fail(400, "missing_image", f"{label} is missing.")
    if len(data) > MAX_UPLOAD_BYTES:
        raise fail(413, "too_large", f"{label} is larger than 10 MB.")
    try:
        probe = Image.open(io.BytesIO(data))
        fmt = probe.format
        probe.verify()
        img = Image.open(io.BytesIO(data))
        img = ImageOps.exif_transpose(img)
        img.load()
    except (UnidentifiedImageError, OSError, SyntaxError, Image.DecompressionBombError):
        raise fail(415, "unsupported_type", f"{label} is not a valid JPG, PNG or WEBP image.") from None
    if fmt not in {"JPEG", "PNG", "WEBP"}:
        raise fail(415, "unsupported_type", f"{label} is not a JPG, PNG or WEBP image.")
    if min(img.size) < MIN_SIDE:
        raise fail(422, "too_small", f"{label} is too small ({img.size[0]}×{img.size[1]}). Use at least {MIN_SIDE} px on the shorter side.")
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))  # cut-out product shots: white, not black
        bg.paste(rgba, mask=rgba.getchannel("A"))
        return bg
    return img.convert("RGB")


def require_token(authorization: Optional[str] = Header(default=None)) -> None:
    if SERVICE_TOKEN and not hmac.compare_digest(authorization or "", f"Bearer {SERVICE_TOKEN}"):
        raise fail(401, "unauthorized", "Missing or invalid service token.")


# --------------------------------------------------------------------------- API
@asynccontextmanager
async def lifespan(_: FastAPI):
    threading.Thread(target=engine.load, name="model-loader", daemon=True).start()
    threading.Thread(target=worker, name="inference", daemon=True).start()
    threading.Thread(target=janitor, name="janitor", daemon=True).start()
    yield


app = FastAPI(title="VELL try-on service", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)


@app.get("/health", dependencies=[Depends(require_token)])
def health() -> dict:
    with jobs_lock:
        waiting = sum(1 for j in jobs.values() if j.status in ("queued", "processing"))
    return {
        "status": engine.state,
        "reason": engine.reason,
        "model": "FASHN VTON v1.5",
        "device": engine.device,
        "gpu": engine.gpu,
        "vram_gb": engine.vram_gb,
        "num_timesteps": NUM_TIMESTEPS,
        "categories": sorted(MODEL_CATEGORIES) + sorted(EXPERIMENTAL_CATEGORIES),
        "experimental_categories": sorted(EXPERIMENTAL_CATEGORIES),
        "jobs_waiting": waiting,
    }


@app.post("/jobs", status_code=202, dependencies=[Depends(require_token)])
def create_job(
    person_image: UploadFile = File(...),
    garment_image: UploadFile = File(...),
    category: str = Form(...),
    garment_photo_type: str = Form("model"),
    seed: int = Form(42),
) -> dict:
    if engine.state != "ready":
        message = engine.reason or ("The model is still loading. Try again in a minute." if engine.state in ("starting", "loading") else "The model is not available.")
        raise fail(503, "model_" + engine.state, message)
    if category not in MODEL_CATEGORIES and category not in EXPERIMENTAL_CATEGORIES:
        raise fail(422, "bad_category", "Choose an outfit type: tops, bottoms, one-pieces or saree (experimental).")
    if garment_photo_type not in PHOTO_TYPES:
        raise fail(422, "bad_photo_type", "garment_photo_type must be 'model' or 'flat-lay'.")

    person = read_image(person_image, "Your photo")
    garment = read_image(garment_image, "The outfit image")

    with jobs_lock:
        if sum(1 for j in jobs.values() if j.status in ("queued", "processing")) >= MAX_QUEUE:
            raise fail(429, "busy", "The try-on service is busy. Please try again in a few minutes.")
        job = Job(
            id=uuid.uuid4().hex,
            person=person,
            garment=garment,
            category=category,
            model_category=EXPERIMENTAL_CATEGORIES.get(category, category),
            photo_type=garment_photo_type,
            seed=max(0, min(seed, 2**32 - 1)),
            experimental=category in EXPERIMENTAL_CATEGORIES,
            created=time.time(),
        )
        jobs[job.id] = job
    work.put(job.id)
    return {"job_id": job.id}


@app.get("/jobs/{job_id}", dependencies=[Depends(require_token)])
def get_job(job_id: str) -> dict:
    with jobs_lock:
        job = jobs.get(job_id)
        if job is None:
            raise fail(404, "not_found", "This try-on job is unknown or has expired.")
        position = None
        if job.status == "queued":
            position = 1 + sum(1 for j in jobs.values() if j.status in ("queued", "processing") and j.created < job.created)
    base = {"status": job.status, "experimental": job.experimental, "category": job.category}
    if job.status == "queued":
        return {**base, "position": position}
    if job.status == "processing":
        return {**base, "elapsed": round(time.time() - (job.started or time.time()), 1)}
    if job.status == "failed":
        return {**base, **(job.error or {})}
    job.delivered = job.delivered or time.time()
    return {
        **base,
        "image_base64": base64.b64encode(job.png or b"").decode("ascii"),
        "mime": "image/png",
        "seconds": round((job.finished or 0) - (job.started or 0), 1),
        "device": engine.device,
    }


if __name__ == "__main__":
    import uvicorn

    loopback = HOST in ("127.0.0.1", "localhost", "::1")
    if not loopback and not SERVICE_TOKEN:
        raise SystemExit("Refusing to listen on a public interface without TRYON_SERVICE_TOKEN.")
    uvicorn.run(app, host=HOST, port=PORT, log_level="info")

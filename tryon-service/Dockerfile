# GPU image for the VELL try-on service. Run on a host with an NVIDIA GPU (>= 8 GB VRAM):
#   docker build -t vell-tryon .
#   docker run --gpus all -p 127.0.0.1:8001:8001 -e TRYON_SERVICE_TOKEN=change-me \
#              -v vell-weights:/app/weights -v vell-hf:/root/.cache/huggingface vell-tryon
# Weights are downloaded on first start into the volumes, not baked into the image.
FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime

RUN apt-get update && apt-get install -y --no-install-recommends git libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py download_weights.py ./

ENV HOST=0.0.0.0 PORT=8001
EXPOSE 8001
CMD ["sh", "-c", "python download_weights.py --if-missing && python app.py"]

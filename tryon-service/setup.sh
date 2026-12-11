#!/usr/bin/env bash
# Linux GPU server setup for the VELL try-on service (Python 3.10+, NVIDIA driver installed).
#   ./setup.sh          CUDA build of PyTorch + model + weights
#   ./setup.sh --cpu    CPU-only (very slow)
set -euo pipefail
cd "$(dirname "$0")"
python3 -m venv .venv
. .venv/bin/activate
pip install --upgrade pip
if [[ "${1:-}" == "--cpu" ]]; then
  pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
  pip install -r requirements.txt
  pip uninstall -y onnxruntime-gpu && pip install onnxruntime
else
  pip install torch torchvision --index-url https://download.pytorch.org/whl/cu126
  pip install -r requirements.txt
fi
python download_weights.py --if-missing
python -c "import torch; print('CUDA available:', torch.cuda.is_available())"
echo "Done. Start with: .venv/bin/python app.py"

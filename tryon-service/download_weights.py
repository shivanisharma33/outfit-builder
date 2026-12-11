"""Download FASHN VTON v1.5 weights from the official Hugging Face repositories.

Same files as the upstream scripts/download_weights.py:
  weights/model.safetensors                 fashn-ai/fashn-vton-1.5   (~1.94 GB)
  weights/dwpose/yolox_l.onnx               fashn-ai/DWPose
  weights/dwpose/dw-ll_ucoco_384.onnx       fashn-ai/DWPose
  FASHN human parser (~244 MB)              Hugging Face cache (set HF_HOME to move it)

Usage:  python download_weights.py [--weights-dir ./weights] [--if-missing]
"""

import argparse
import os
import sys

from huggingface_hub import hf_hub_download

HERE = os.path.dirname(os.path.abspath(__file__))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--weights-dir", default=os.environ.get("VTON_WEIGHTS_DIR", os.path.join(HERE, "weights")))
    parser.add_argument("--if-missing", action="store_true", help="skip files that already exist")
    args = parser.parse_args()
    wd = os.path.abspath(args.weights_dir)
    dw = os.path.join(wd, "dwpose")
    os.makedirs(dw, exist_ok=True)

    files = [
        ("fashn-ai/fashn-vton-1.5", "model.safetensors", wd),
        ("fashn-ai/DWPose", "yolox_l.onnx", dw),
        ("fashn-ai/DWPose", "dw-ll_ucoco_384.onnx", dw),
    ]
    for repo, name, dest in files:
        target = os.path.join(dest, name)
        if args.if_missing and os.path.isfile(target):
            print(f"ok      {target}")
            continue
        print(f"get     {repo}/{name}")
        hf_hub_download(repo_id=repo, filename=name, local_dir=dest)

    # The pipeline also downloads this on first load; fetching it now avoids a slow first start.
    try:
        from fashn_human_parser import FashnHumanParser

        FashnHumanParser(device="cpu")
        print("ok      FASHN human parser (Hugging Face cache)")
    except Exception as exc:  # noqa: BLE001
        print(f"note    human parser not pre-fetched ({type(exc).__name__}); it will download on first model load")

    print(f"\nWeights ready in {wd}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

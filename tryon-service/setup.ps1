# Windows setup for the VELL try-on service.
#   .\setup.ps1            NVIDIA GPU (CUDA 12.6 PyTorch build), full model install + weights (~6 GB disk)
#   .\setup.ps1 -Cpu       CPU-only PyTorch (works, but generation takes hours on a laptop CPU)
#   .\setup.ps1 -ApiOnly   API layer only, no model (service starts and reports "unavailable")
param([switch]$Cpu, [switch]$ApiOnly)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Test-Path .venv)) { python -m venv .venv }
$py = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
& $py -m pip install --upgrade pip

if ($ApiOnly) {
  & $py -m pip install -r requirements-api.txt
  Write-Host "`nAPI layer installed. Start with: .venv\Scripts\python app.py"
  exit 0
}

if ($Cpu) {
  & $py -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
} else {
  & $py -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cu126
}
& $py -m pip install -r requirements.txt
if ($Cpu) {
  # Upstream README: on CPU-only hosts replace onnxruntime-gpu with onnxruntime.
  & $py -m pip uninstall -y onnxruntime-gpu
  & $py -m pip install onnxruntime
}
& $py download_weights.py --if-missing
& $py -c "import torch; print('CUDA available:', torch.cuda.is_available()); print('GPU:', torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'none')"
Write-Host "`nDone. Start with: .venv\Scripts\python app.py"

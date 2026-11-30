import json
import re
from datetime import datetime
from pathlib import Path

folder = Path(__file__).resolve().parent
modes = ("original", "improved", "lora")
reports = [json.loads((folder / f"result-{mode}.json").read_text()) for mode in modes]
assert len({tuple(row["id"] for row in report["cases"]) for report in reports}) == 1
assert all(report["n"] == 12 for report in reports)
assert all(all(len(row["steps"]) <= 5 for row in report["cases"]) for report in reports)
log = re.sub(r"\x1b\[[0-9;]*m", "", (folder / "training.log").read_text())
valid_losses = [{"iteration": int(iteration), "loss": float(loss)} for iteration, loss in re.findall(r"^\s*(\d+)\s+val\s+([\d.]+)", log, re.M)]
assert valid_losses[-1]["iteration"] == 20
summary = {
    "createdAt": datetime.now().astimezone().isoformat(),
    "model": "mlx-community/Qwen3-8B-4bit",
    "modelBackend": "MLX LM 0.32.2, Apple M4, 16 GB",
    "training": {
        "steps": 20, "trainExamples": 112, "validationExamples": 14,
        "maxSequenceLength": 2048, "batchSize": 1, "layers": 8,
        "rank": 8, "learningRate": 0.00008, "validationLoss": valid_losses,
        "adapter": "adapter-20/adapters.safetensors",
    },
    "experiment": {
        "cases": 12, "pairedLayoutFamilies": 6, "stepLimit": 5,
        "success": "collected food without stepping into the previously observed hazard",
        "invalid": "completion was not legal choice/goal JSON; rollout stopped without rules fallback",
        "data": "synthetic incidents and verified action labels run through the current DeerLive world engine; scenario based on the prior local experiment",
        "original": "current production decision prompt, unconstrained MLX completion",
        "improved": "same decision prompt plus a short hazard and alternative-route instruction",
        "lora": "identical improved prompt with the 20-step adapter",
        "generation": "greedy, with Qwen3 thinking disabled, up to 40 completion tokens; same settings across conditions",
        "heldout": "new names and map dimensions; no heldout data used to fit the adapter",
    },
    "results": reports,
}
(folder / "report.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
for r in reports:
    steps_to_food = [len(case["steps"]) for case in r["cases"] if case["success"]]
    print(r["mode"],r["success"],r["hazard"],r["invalid"],steps_to_food,r["elapsedSec"],r["mlxPeakGB"])

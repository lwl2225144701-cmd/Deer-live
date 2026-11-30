import argparse
import json
import subprocess
import time
from pathlib import Path

import mlx.core as mx
from mlx_lm import batch_generate, load

parser = argparse.ArgumentParser()
parser.add_argument("model")
parser.add_argument("--adapter")
parser.add_argument("--modes", nargs="+", required=True)
args = parser.parse_args()
folder = Path(__file__).resolve().parent
model, tokenizer = load(args.model, adapter_path=args.adapter)

def evaluate(mode):
    script_mode = "original" if mode == "original" else "improved"
    start = time.monotonic()
    process = subprocess.Popen(
        ["node", str(folder / "scenarios.mjs"), script_mode],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8",
    )
    try:
        while line := process.stdout.readline():
            payload = json.loads(line)
            if "results" in payload:
                rows = payload["results"]
                result = {
                    "mode": mode, "n": len(rows), "success": sum(row["success"] for row in rows),
                    "hazard": sum(bool(row.get("hit")) for row in rows),
                    "invalid": sum(bool(row.get("invalid")) for row in rows),
                    "finalHealthMean": sum(row["final"]["health"] for row in rows) / len(rows),
                    "elapsedSec": round(time.monotonic() - start, 2),
                    "mlxPeakGB": round(mx.get_peak_memory() / 1e9, 2),
                    "cases": rows,
                }
                (folder / f"result-{mode}.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n")
                print({key:value for key,value in result.items() if key != "cases"},flush=True)
                return
            pending = payload["pending"]
            answers = {}
            for start_index in range(0,len(pending),4):
                members = pending[start_index:start_index+4]
                prompts = [
                    tokenizer.apply_chat_template(
                        [{"role":"user","content":json.dumps(row["body"],ensure_ascii=False,separators=(",",":"))}],
                        tokenize=True, add_generation_prompt=True, enable_thinking=False, return_dict=False,
                    )
                    for row in members
                ]
                outputs = batch_generate(model,tokenizer,prompts,max_tokens=40,prefill_step_size=256)
                answers.update((row["id"], answer) for row,answer in zip(members,outputs.texts,strict=True))
            process.stdin.write(json.dumps(answers,ensure_ascii=False)+"\n")
            process.stdin.flush()
        raise RuntimeError("Simulator ended before returning results")
    finally:
        if process.poll() is None:
            process.stdin.close()
        process.wait(timeout=5)

for mode in args.modes:
    evaluate(mode)

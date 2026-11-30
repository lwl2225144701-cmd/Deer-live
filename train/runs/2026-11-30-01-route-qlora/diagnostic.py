import json
from pathlib import Path
import subprocess


def evaluate_fixed_route(folder):
    steps = {}
    with subprocess.Popen(
        ["node", str(folder / "scenarios.mjs"), "improved"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    ) as process:
        for line in process.stdout:
            frame = json.loads(line)
            if "results" in frame:
                process.stdin.close()
                if process.wait(timeout=5) != 0:
                    raise RuntimeError("模拟器进程失败")
                return frame["results"]

            replies = {}
            for case in frame["pending"]:
                case_id = case["id"]
                step = steps.get(case_id, 0)
                schema = case["body"]["responseSchema"]["properties"]
                answer = {"choice": "south" if step == 0 else "explore"}
                if "goal" in schema:
                    answer["goal"] = "none"
                replies[case_id] = json.dumps(answer)
                steps[case_id] = step + 1
            process.stdin.write(json.dumps(replies) + "\n")
            process.stdin.flush()
    raise RuntimeError("模拟器未返回评估结果")


if __name__ == "__main__":
    folder = Path(__file__).resolve().parent
    report_path = folder / "report.json"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    rows = evaluate_fixed_route(folder)
    successful = [row["id"] for row in rows if row["success"]]
    report["diagnosticBaseline"] = {
        "policy": "south once, then explore in place",
        "n": len(rows),
        "success": len(successful),
        "hazard": sum(bool(row.get("hit")) for row in rows),
        "successIds": successful,
        "cases": rows,
    }
    lora = next(result for result in report["results"] if result["mode"] == "lora")
    report["loraFirstActions"] = {
        "south": sum(row["steps"][0].get("choice") == "south" for row in lora["cases"]),
    }
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

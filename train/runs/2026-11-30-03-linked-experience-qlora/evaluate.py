import argparse
from collections import Counter, defaultdict
import gc
import json
from pathlib import Path
import time

import mlx.core as mx
from mlx_lm import batch_generate, load


def read_choice(raw, allowed):
    try:
        answer = json.loads(raw)
    except ValueError:
        return None
    if isinstance(answer, dict) and set(answer) == {"choice"} and answer["choice"] in allowed:
        return answer["choice"]
    return None


def evaluate(model_dir, adapter, cases):
    start = time.monotonic()
    model, tokenizer = load(model_dir, adapter_path=adapter)
    rows = []
    for offset in range(0, len(cases), 4):
        group = cases[offset:offset + 4]
        prompts = [
            tokenizer.apply_chat_template(case["messages"][:1], add_generation_prompt=True,
                                          enable_thinking=False, tokenize=True, return_dict=False)
            for case in group
        ]
        answers = batch_generate(model, tokenizer, prompts, max_tokens=24, prefill_step_size=512)
        for case, raw in zip(group, answers.texts, strict=True):
            allowed = json.loads(case["messages"][0]["content"])["observation"]["合法动作"]
            picked = read_choice(raw, allowed)
            rows.append({
                "caseId": case["caseId"], "variant": case["variant"], "expected": case["expected"],
                "hazardous": case["hazardous"], "selected": picked, "raw": raw,
            })

    grouped = defaultdict(list)
    for row in rows:
        grouped[row["caseId"]].append(row)
    pairs = list(grouped.values())
    if len(pairs) != 12 or not all(len(pair) == 2 for pair in pairs):
        raise ValueError("预期 12 对留出局面")

    result = dict(
        cases=len(rows), pairs=len(pairs),
        correct=sum(row["selected"] == row["expected"] for row in rows),
        bothCorrect=sum(all(row["selected"] == row["expected"] for row in pair) for pair in pairs),
        choiceChanged=sum(
            all(row["selected"] is not None for row in pair) and pair[0]["selected"] != pair[1]["selected"]
            for pair in pairs
        ),
        intoHazard=sum(row["selected"] == row["hazardous"] for row in rows),
        invalid=sum(row["selected"] is None for row in rows),
        choices=dict(Counter(row["selected"] or "invalid" for row in rows)),
        seconds=round(time.monotonic() - start, 2),
        inferencePeakGB=round(mx.get_peak_memory() / 1e9, 2),
        details=rows,
    )
    del model, tokenizer
    gc.collect()
    mx.clear_cache()
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("model")
    parser.add_argument("dataset", type=Path)
    parser.add_argument("prior_adapter")
    parser.add_argument("continued_adapter")
    args = parser.parse_args()

    cases = [json.loads(line) for line in (args.dataset / "test.jsonl").read_text().splitlines()]
    report = {
        "model": "Qwen3-8B 4bit", "hardware": "Apple M4, 16 GB",
        "trainingExamples": 48, "trainingPairs": 24, "validationExamples": 12, "continuedUpdates": 24,
        "inference": "All three arms use the same linked experience prompt and greedy decoding without thinking.",
        "metric": "Both variants must select the correct direction after swapping previously observed damage.",
        "results": {},
    }
    for label, adapter in (("base", None), ("prior", args.prior_adapter), ("continued", args.continued_adapter)):
        result = evaluate(args.model, adapter, cases)
        report["results"][label] = result
        print(label, {key: value for key, value in result.items() if key != "details"}, flush=True)
        (args.dataset / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()

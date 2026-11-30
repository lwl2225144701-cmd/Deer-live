import argparse
from collections import Counter, defaultdict
import gc
import json
from pathlib import Path
import time

import mlx.core as mx
from mlx_lm import batch_generate, load

parser = argparse.ArgumentParser()
parser.add_argument("model")
parser.add_argument("adapter")
args=parser.parse_args()
root=Path(__file__).parent
cases=[json.loads(line) for line in (root/"test.jsonl").read_text().splitlines()]

def chosen(raw, allowed):
    try:
        obj=json.loads(raw)
        if isinstance(obj,dict) and set(obj)=={"choice"} and obj["choice"] in allowed:
            return obj["choice"]
    except (ValueError, TypeError):
        pass
    return None

def experiment(adapter):
    start=time.monotonic()
    model,tokenizer=load(args.model,adapter_path=adapter)
    rows=[]
    for offset in range(0,len(cases),4):
        group=cases[offset:offset+4]
        tokens=[tokenizer.apply_chat_template(
            c["messages"][:1],add_generation_prompt=True,enable_thinking=False,tokenize=True,return_dict=False
        ) for c in group]
        output=batch_generate(model,tokenizer,tokens,max_tokens=24,prefill_step_size=512)
        for case,raw in zip(group,output.texts,strict=True):
            allowed=json.loads(case["messages"][0]["content"])["observation"]["合法动作"]
            action=chosen(raw,allowed)
            rows.append({"caseId":case["caseId"],"variant":case["variant"],"expected":case["expected"],
                         "hazardous":case["hazardous"],"selected":action,"raw":raw})
    grouped=defaultdict(list)
    for row in rows:
        grouped[row["caseId"]].append(row)
    paired=list(grouped.values())
    assert len(paired)==12 and all(len(pair)==2 for pair in paired)
    result=dict(
        cases=len(rows), pairs=len(paired),
        correct=sum(r["selected"]==r["expected"] for r in rows),
        bothCorrect=sum(all(r["selected"]==r["expected"] for r in pair) for pair in paired),
        choiceChanged=sum(all(r["selected"] is not None for r in pair) and pair[0]["selected"]!=pair[1]["selected"] for pair in paired),
        intoHazard=sum(r["selected"]==r["hazardous"] for r in rows),
        invalid=sum(r["selected"] is None for r in rows),
        choices=dict(Counter(r["selected"] or "invalid" for r in rows)),
        seconds=round(time.monotonic()-start,2),
        inferencePeakGB=round(mx.get_peak_memory()/1e9,2),
        details=rows,
    )
    del model,tokenizer
    gc.collect()
    mx.clear_cache()
    return result

results={}
for label, adapter in (("base",None),("lora",args.adapter)):
    results[label]=experiment(adapter)
    print(label,{k:v for k,v in results[label].items() if k!="details"},flush=True)
    (root/"report.json").write_text(json.dumps(
        dict(
            model="Qwen3-8B 4bit",hardware="Apple M4, 16 GB",trainingExamples=48,
            trainingPairs=24,validationExamples=12,trainingUpdates=24,
            inference="Both arms use the identical compact prompt and greedy decoding with thinking disabled.",
            metric="Both variants must select the correct direction after the historical hazard is swapped. This is a single action test.",
            results=results,
        ),ensure_ascii=False,indent=2)+"\n")

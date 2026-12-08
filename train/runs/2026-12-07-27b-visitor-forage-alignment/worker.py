"""本机 Qwen3-8B-4bit stdio 推理进程（离线、greedy temp=0.0、支持 enum/oneOf JSON Schema 约束与自由生成回退）。"""
import argparse
import json
import sys
from collections import defaultdict
from itertools import product
from pathlib import Path

import mlx.core as mx
from mlx_lm import generate, load
from mlx_lm.sample_utils import make_sampler


def schema_objects(schema):
    if not isinstance(schema, dict):
        raise ValueError("schema must be dict")
    if "oneOf" in schema:
        values = []
        for branch in schema["oneOf"]:
            values.extend(schema_objects(branch))
        return values
    if schema.get("type") == "object" or "properties" in schema:
        required = schema["required"]
        properties = schema["properties"]
        fields = []
        for field in required:
            prop = properties[field]
            if "const" in prop:
                fields.append([prop["const"]])
            elif "enum" in prop:
                fields.append(prop["enum"])
            else:
                raise ValueError(f"unsupported non-enum field: {field}")
        return [dict(zip(required, values)) for values in product(*fields)]
    raise ValueError("unsupported schema")


def enum_constraint(schema, tokenizer, prompt_length):
    previews = defaultdict(set)
    for value in schema_objects(schema):
        content = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        tokens = tuple(tokenizer.encode(content, add_special_tokens=False))
        for index, token in enumerate(tokens):
            previews[tokens[:index]].add(token)
        previews[tokens].update(tokenizer.eos_token_ids)

    def constrain(tokens, logits):
        prefix = tuple(tokens[prompt_length:].tolist())
        allowed = mx.array(sorted(previews[prefix]))
        vocabulary = mx.arange(logits.shape[-1])
        mask = mx.any(vocabulary[:, None] == allowed[None, :], axis=1)
        return mx.where(mask, logits, -mx.inf)

    return constrain


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("model", type=Path)
    args = parser.parse_args()
    if not args.model.is_dir():
        parser.error("model directory not found")
    model, tokenizer = load(str(args.model.resolve()))
    sampler = make_sampler(temp=0.0)
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request = json.loads(line)
        messages = request["messages"]
        schema = request.get("schema")
        max_tokens = int(request.get("max_tokens") or 128)
        tokens = tokenizer.apply_chat_template(
            messages, add_generation_prompt=True, enable_thinking=False, tokenize=True, return_dict=False,
        )
        options = {}
        constrained = False
        if schema:
            try:
                options["logits_processors"] = [enum_constraint(schema, tokenizer, len(tokens))]
                constrained = True
            except ValueError:
                constrained = False
        content = generate(model, tokenizer, tokens, max_tokens=max_tokens, sampler=sampler, **options)
        print(json.dumps({"content": content, "promptTokens": len(tokens), "constrained": constrained}), flush=True)


if __name__ == "__main__":
    main()

import argparse
from collections import defaultdict
from itertools import product
import json
from pathlib import Path

import mlx.core as mx
from mlx_lm import generate, load
from mlx_lm.sample_utils import make_sampler


def schema_objects(schema):
    if "oneOf" in schema:
        values = []
        for branch in schema["oneOf"]:
            values.extend(schema_objects(branch))
        return values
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
            raise ValueError(f"unsupported schema field: {field}")
    return [dict(zip(required, values)) for values in product(*fields)]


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
    parser.add_argument("--adapter", type=Path)
    parser.add_argument("--schema", action="store_true")
    args = parser.parse_args()
    if not args.model.is_dir() or (args.adapter and not args.adapter.is_dir()):
        parser.error("model and adapter must be local directories")
    model, tokenizer = load(str(args.model.resolve()), adapter_path=str(args.adapter.resolve()) if args.adapter else None)
    sampler = make_sampler(temp=0.0)
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        request = json.loads(line)
        tokens = tokenizer.apply_chat_template(
            request["messages"], add_generation_prompt=True, enable_thinking=False, tokenize=True, return_dict=False,
        )
        options = {}
        if args.schema:
            try:
                options["logits_processors"] = [enum_constraint(request["format"], tokenizer, len(tokens))]
            except ValueError:
                pass
        reply = generate(model, tokenizer, tokens, max_tokens=request["options"]["num_predict"], sampler=sampler, **options)
        print(json.dumps({"content": reply}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    import sys
    main()

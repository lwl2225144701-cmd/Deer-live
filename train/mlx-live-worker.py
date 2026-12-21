import argparse
from collections import defaultdict
from itertools import product
import json
from pathlib import Path
import sys
import time

import mlx.core as mx
from mlx_lm import generate, load
from mlx_lm.models import cache as cache_mod
from mlx_lm.sample_utils import make_sampler
from mlx_lm.utils import maybe_set_recommended_wired_limit


def can_enum_constrain(schema):
    if not isinstance(schema, dict):
        return False
    fields = schema.get("required")
    props = schema.get("properties")
    if not isinstance(fields, list) or not fields or not isinstance(props, dict):
        return False
    total = 1
    for field in fields:
        prop = props.get(field)
        if not isinstance(prop, dict) or not isinstance(prop.get("enum"), list) or not prop["enum"]:
            return False
        total *= len(prop["enum"])
        if total > 256:
            return False
    return True


_PREVIEWS_CACHE = {}


def get_previews(schema, tokenizer):
    key = json.dumps(schema, sort_keys=True, ensure_ascii=False)
    cached = _PREVIEWS_CACHE.get(key)
    if cached is not None:
        return cached
    fields = schema["required"]
    properties = schema["properties"]
    previews = defaultdict(set)
    for values in product(*(properties[field]["enum"] for field in fields)):
        content = json.dumps(dict(zip(fields, values, strict=True)), ensure_ascii=False, separators=(",", ":"))
        tokens = tuple(tokenizer.encode(content, add_special_tokens=False))
        for index, token in enumerate(tokens):
            previews[tokens[:index]].add(token)
        previews[tokens].update(tokenizer.eos_token_ids)
    if len(_PREVIEWS_CACHE) > 128:
        _PREVIEWS_CACHE.clear()
    _PREVIEWS_CACHE[key] = previews
    return previews


def enum_constraint(schema, tokenizer, prompt_length):
    previews = get_previews(schema, tokenizer)

    def constrain(tokens, logits):
        prefix = tuple(tokens[prompt_length:].tolist())
        allowed_list = sorted(previews[prefix])
        if not allowed_list:
            return logits
        allowed = mx.array(allowed_list)
        vocabulary = mx.arange(logits.shape[-1])
        mask = mx.any(vocabulary[:, None] == allowed[None, :], axis=1)
        return mx.where(mask, logits, -mx.inf)

    return constrain


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("model", type=Path)
    parser.add_argument("--adapter", type=Path)
    parser.add_argument(
        "--coexist-3d",
        action="store_true",
        help="与 3D 渲染共存的低内存模式：不锁定大块联动内存、限制 Metal 缓存为 192MB、分片让出 GPU 并每步清理缓存",
    )
    args = parser.parse_args()
    if not args.model.is_dir() or (args.adapter and not args.adapter.is_dir()):
        parser.error("model and adapter must be local directories")

    coexist_3d = bool(args.coexist_3d)
    if coexist_3d:
        mx.set_cache_limit(192 * 1024 * 1024)
    else:
        _ = maybe_set_recommended_wired_limit()
    model, tokenizer = load(
        str(args.model.resolve()),
        adapter_path=str(args.adapter.resolve()) if args.adapter else None,
    )
    samplers = {(0.0, 1.0): make_sampler(temp=0.0)}
    cached_prefix_tokens = []
    prompt_cache = None

    def prepare_prompt_cache(full_tokens):
        nonlocal cached_prefix_tokens, prompt_cache
        target_prefix = full_tokens[:-1]
        if not target_prefix:
            return None, 0
        if prompt_cache is not None and cache_mod.can_trim_prompt_cache(prompt_cache):
            lcp = 0
            limit = min(len(cached_prefix_tokens), len(target_prefix))
            while lcp < limit and cached_prefix_tokens[lcp] == target_prefix[lcp]:
                lcp += 1
            if lcp > 0:
                to_trim = len(cached_prefix_tokens) - lcp
                if to_trim > 0:
                    cache_mod.trim_prompt_cache(prompt_cache, to_trim)
                    cached_prefix_tokens = cached_prefix_tokens[:lcp]
            else:
                prompt_cache = cache_mod.make_prompt_cache(model)
                cached_prefix_tokens = []
        else:
            prompt_cache = cache_mod.make_prompt_cache(model)
            cached_prefix_tokens = []

        delta = target_prefix[len(cached_prefix_tokens) :]
        if delta:
            arr = mx.array([delta], dtype=mx.int32)
            pos = 0
            step = 256 if coexist_3d else 1024
            while pos < arr.shape[1]:
                _ = model(arr[:, pos : pos + step], cache=prompt_cache)
                mx.eval([c.state for c in prompt_cache])
                pos += step
                if coexist_3d and pos < arr.shape[1]:
                    time.sleep(0.008)
            cached_prefix_tokens = list(target_prefix)
            mx.clear_cache()

        return prompt_cache, prompt_cache[0].offset

    print(json.dumps({"ready": True}), flush=True)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
            tokens = tokenizer.apply_chat_template(
                request["messages"],
                add_generation_prompt=True,
                enable_thinking=False,
                tokenize=True,
                return_dict=False,
            )
            req_opts = request.get("options") or {}
            n = max(1, min(8, int(request.get("n") or 1)))
            temp = round(float(req_opts.get("temperature", 0.0)), 2)
            default_top_p = 1.0 if temp <= 0 else (0.99 if n > 1 else 0.92)
            top_p = round(float(req_opts.get("top_p", default_top_p)), 3)
            sampler_key = (temp, top_p)
            if sampler_key not in samplers:
                samplers[sampler_key] = make_sampler(temp=temp, top_p=top_p)
            options = {}
            schema = request.get("format")
            constrained = can_enum_constrain(schema)
            max_tokens = int(req_opts.get("num_predict") or (48 if constrained else 256))
            if constrained:
                max_tokens = min(max_tokens, 64)

            if len(tokens) > 1:
                kv, base_offset = prepare_prompt_cache(tokens)
                suffix_tokens = tokens[-1:]
                if constrained:
                    options["logits_processors"] = [enum_constraint(schema, tokenizer, len(suffix_tokens))]

                def run_one():
                    nonlocal cached_prefix_tokens, prompt_cache
                    try:
                        return generate(
                            model,
                            tokenizer,
                            suffix_tokens,
                            max_tokens=max_tokens,
                            sampler=samplers[sampler_key],
                            prompt_cache=kv,
                            **options,
                        )
                    finally:
                        if kv is not None:
                            extra = kv[0].offset - base_offset
                            if extra > 0:
                                cache_mod.trim_prompt_cache(kv, extra)
                            if kv[0].offset != base_offset:
                                prompt_cache = None
                                cached_prefix_tokens = []

                if n == 1:
                    reply = run_one()
                    if coexist_3d:
                        mx.clear_cache()
                    print(json.dumps({"content": reply}, ensure_ascii=False), flush=True)
                else:
                    replies = [run_one() for _ in range(n)]
                    if coexist_3d:
                        mx.clear_cache()
                    print(json.dumps({"contents": replies}, ensure_ascii=False), flush=True)
            else:
                if constrained:
                    options["logits_processors"] = [enum_constraint(schema, tokenizer, len(tokens))]
                if n == 1:
                    reply = generate(
                        model,
                        tokenizer,
                        tokens,
                        max_tokens=max_tokens,
                        sampler=samplers[sampler_key],
                        **options,
                    )
                    if coexist_3d:
                        mx.clear_cache()
                    print(json.dumps({"content": reply}, ensure_ascii=False), flush=True)
                else:
                    replies = [
                        generate(
                            model,
                            tokenizer,
                            tokens,
                            max_tokens=max_tokens,
                            sampler=samplers[sampler_key],
                            **options,
                        )
                        for _ in range(n)
                    ]
                    if coexist_3d:
                        mx.clear_cache()
                    print(json.dumps({"contents": replies}, ensure_ascii=False), flush=True)
        except Exception as err:
            prompt_cache = None
            cached_prefix_tokens = []
            print(json.dumps({"error": str(err)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()

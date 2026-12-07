"""本机 Qwen3 8B 的 OpenAI 兼容小服务，供正式 DeerLive 启动链路验收使用。
- 只监听 127.0.0.1；
- 按 DeerLive 请求里的 response_format.json_schema 做 token 级约束；
- 每次请求与回复追加写入 JSONL，供验收核对。
"""
import argparse
import json
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import product
from pathlib import Path
from threading import Lock

import mlx.core as mx
from mlx_lm import generate, load
from mlx_lm.sample_utils import make_sampler


def schema_objects(schema):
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
                raise ValueError(f"unsupported schema field: {field}")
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


class State:
    model = None
    tokenizer = None
    sampler = None
    log = None
    lock = Lock()


def make_handler():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            if self.path not in ("/v1/chat/completions", "/chat/completions"):
                self.send_error(404)
                return
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
            messages = body.get("messages", [])
            schema = (body.get("response_format") or {}).get("json_schema", {}).get("schema")
            max_tokens = int(body.get("max_tokens") or 128)
            with State.lock:
                tokenizer = State.tokenizer
                tokens = tokenizer.apply_chat_template(messages, add_generation_prompt=True, enable_thinking=False,
                                                        tokenize=True, return_dict=False)
                options = {}
                if schema:
                    try:
                        options["logits_processors"] = [enum_constraint(schema, tokenizer, len(tokens))]
                    except ValueError:
                        pass
                content = generate(State.model, tokenizer, tokens, max_tokens=max_tokens, sampler=State.sampler, **options)
                if State.log:
                    with open(State.log, "a", encoding="utf-8") as handle:
                        handle.write(json.dumps({"request": body, "content": content}, ensure_ascii=False) + "\n")
            response = {"id": "local", "object": "chat.completion", "model": body.get("model", "local"),
                        "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": content}}],
                        "usage": {"prompt_tokens": len(tokens), "completion_tokens": 0, "total_tokens": len(tokens)}}
            payload = json.dumps(response, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("model", type=Path)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--log", type=Path)
    args = parser.parse_args()
    State.model, State.tokenizer = load(str(args.model.resolve()))
    State.sampler = make_sampler(temp=0.0)
    State.log = args.log
    if State.log:
        State.log.parent.mkdir(parents=True, exist_ok=True)
        State.log.write_text("", encoding="utf-8")
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler())
    print(json.dumps({"ready": True, "port": args.port}), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
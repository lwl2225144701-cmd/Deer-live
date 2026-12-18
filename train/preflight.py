import json
import sys
from pathlib import Path

from mlx_lm.tokenizer_utils import load

tokenizer = load(Path(sys.argv[1]))
data = Path(sys.argv[2])
maximum = 0
for split in ("train", "valid"):
    rows = [json.loads(line)["messages"] for line in (data/f"{split}.jsonl").read_text().splitlines()]
    sizes = []
    for messages in rows:
        tokens = tokenizer.apply_chat_template(messages, tokenize=True, return_dict=False)
        test_prefix = tokenizer.apply_chat_template(messages[:-1], tokenize=True, return_dict=False, add_generation_prompt=True, enable_thinking=False)
        if tokens[:len(test_prefix)] != test_prefix:
            raise ValueError("Prompt template mismatch between evaluation and training")
        sizes.append(len(tokens))
    maximum = max(maximum,max(sizes))
    print(f"{split}: {len(sizes)} rows, {min(sizes)}–{max(sizes)} tokens, median {sorted(sizes)[len(sizes)//2]}")
max_limit = int(sys.argv[3]) if len(sys.argv) > 3 else 4096
if maximum > max_limit:
    raise ValueError(f"Training examples exceed {max_limit} tokens")

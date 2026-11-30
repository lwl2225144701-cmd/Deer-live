import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const program = fileURLToPath(new URL('./runs/2026-11-30-09-hazard-detour/mlx-worker.py', import.meta.url));

export async function startLocalMlxWorker({ adapter, enforceSchema = false } = {}) {
  const model = join(root, 'data/finetune/qwen3-8b-4bit');
  const worker = spawn(join(root, 'data/finetune/.venv/bin/python'),
    ['-u', program, model, ...(adapter ? ['--adapter', join(root, adapter)] : []), ...(enforceSchema ? ['--schema'] : [])], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
    });
  const closed = once(worker, 'close');
  const reader = createInterface({ input: worker.stdout });
  const lines = reader[Symbol.asyncIterator]();
  async function receive() {
    const line = await lines.next();
    if (line.done) throw new Error('本机 MLX 进程没有返回结果');
    return JSON.parse(line.value);
  }
  async function close() {
    worker.stdin.end();
    reader.close();
    const [code] = await closed;
    if (code !== 0) throw new Error(`本机 MLX 进程退出状态 ${code}`);
  }
  if (!(await receive()).ready) throw new Error('本机 MLX 模型未准备好');
  return {
    async generate(body) {
      worker.stdin.write(JSON.stringify(body) + '\n');
      return (await receive()).content;
    },
    close,
  };
}

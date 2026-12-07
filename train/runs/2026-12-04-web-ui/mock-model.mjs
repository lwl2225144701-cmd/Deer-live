import { createServer } from 'node:http';
const server = createServer((req, res) => {
  let body = '';
  req.on('data', chunk => body += chunk);
  req.on('end', () => {
    let reply = { choice: 'rest' };
    try {
      const input = JSON.parse(JSON.parse(body).messages?.[0]?.content ?? '{}');
      if (Array.isArray(input.candidates)) reply = { target: input.candidates[0]?.id ?? 'none' };
      else if (input.responseSchema?.properties?.intent) reply = { intent: 'rest', goal: null };
      else if (input.responseSchema?.oneOf) reply = { intent: 'rest' };
      else if (input.phase?.name === 'at-food') reply = { choice: 'explore' };
      else if (input.phase?.name === 'carrying-food') reply = { choice: (input.body?.hunger ?? 0) >= (input.phase?.hungryAt ?? 60) ? 'eat' : 'rest' };
    } catch {}
    const payload = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] });
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(payload);
  });
});
server.listen(8792, '127.0.0.1', () => console.log('mock-ready'));

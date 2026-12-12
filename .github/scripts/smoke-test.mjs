import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, ['bin/vigebit-mcp.mjs'], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buf = '';
const responses = [];
child.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    responses.push(JSON.parse(line));
  }
});

child.stdin.write(
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'ci-smoke', version: '1.0.0' },
    },
  }) + '\n',
);
child.stdin.write(
  JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {},
  }) + '\n',
);
child.stdin.end();

child.on('close', (code) => {
  assert.equal(code, 0, `MCP server exited with code ${code}`);
  const init = responses.find((r) => r.id === 1);
  const list = responses.find((r) => r.id === 2);
  assert.equal(init?.result?.serverInfo?.name, 'vibegit', 'initialize must return serverInfo.name = vibegit');
  assert.ok(Array.isArray(list?.result?.tools) && list.result.tools.length >= 20, 'must expose >= 20 MCP tools');
  console.log(`MCP smoke test OK: server=${init.result.serverInfo.name} tools=${list.result.tools.length}`);
});

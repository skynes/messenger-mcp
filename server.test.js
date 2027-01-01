import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { configurations } from './bridges.js';
import { approvalServer } from './approve.js';

const telegram = {
  MCP_TELEGRAM_ACCOUNT: 'demo', MCP_TELEGRAM_TOKEN: 'a'.repeat(40),
  MCP_TELEGRAM_CHATS: '{"team":"-12345"}', MCP_TELEGRAM_URL: 'http://127.0.0.1:8083',
};
const whatsapp = {
  MCP_WHATSAPP_ACCOUNT: 'other', MCP_WHATSAPP_TOKEN: 'b'.repeat(40),
  MCP_WHATSAPP_CHATS: '{"support":"123456@g.us"}', MCP_WHATSAPP_URL: 'http://127.0.0.1:3082',
};

test('local reviewer authenticates before prompting and binds approval to the request', async context => {
  const token = 'x'.repeat(40);
  const reviews = [];
  const server = approvalServer(token, async data => { reviews.push(data); return true; });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => server.close());
  const nonce = crypto.randomUUID();
  const post = headers => fetch(`http://127.0.0.1:${server.address().port}/approve`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ provider: 'telegram', account: 'demo', nonce, action: 'send_file', chat_id: '-12345',
      args: { chat: 'team', filename: 'file.txt', data_base64: 'YQ==' } }),
  });
  const authorization = `Bearer ${token}`;
  assert.equal((await post({})).status, 403);
  assert.equal((await post({ authorization, origin: 'https://example.org' })).status, 403);
  assert.equal(reviews.length, 0);
  const result = await (await post({ authorization })).json();
  assert.equal(result.approved, true);
  assert.equal(result.nonce, nonce);
  assert.equal(reviews[0].args.bytes, 1);
  assert.equal(reviews[0].args.data_base64, undefined);
});

async function connect(context, env) {
  const client = new Client({ name: 'fixture', version: '1' });
  context.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('./server.js', import.meta.url))], env }));
  return client;
}

test('missing, unsafe or ambiguous host settings fail closed', () => {
  for (const env of [{}, { MCP_TELEGRAM_ACCOUNT: 'demo' }, { ...telegram, MCP_TELEGRAM_CHATS: '{}' },
    { ...telegram, MCP_TELEGRAM_CHATS: '{"team":"@public"}' },
    { ...whatsapp, MCP_WHATSAPP_CHATS: '{"team":"status@broadcast"}' },
    { ...telegram, MCP_TELEGRAM_URL: 'http://example.org' },
    { ...telegram, MCP_TELEGRAM_URL: 'https://user@example.org' },
    { ...whatsapp, MCP_WHATSAPP_ACCOUNT: '../demo' }]) assert.throws(() => configurations(env));
});

test('single-provider discovery never enumerates the account', async context => {
  const client = await connect(context, whatsapp);
  assert.equal(client.getServerVersion().name, 'messenger-mcp');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['whatsapp_history', 'whatsapp_list_chats', 'whatsapp_search']);
  assert.doesNotMatch(JSON.stringify(tools), /123456|@g.us/);
  const result = await client.callTool({ name: 'whatsapp_list_chats', arguments: {} });
  assert.deepEqual(JSON.parse(result.content[0].text), { chats: ['support'] });
});

test('stdio enforces routing, chat scope, limits and response minimization', async context => {
  const requests = [];
  let mode = 'normal';
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push([request.method, request.url, request.headers.authorization, body]);
    if (mode === 'redirect') return response.writeHead(302, { location: '/other' }).end();
    response.setHeader('content-type', 'application/json');
    if (mode === 'large') return response.end(' '.repeat(1024 * 1024 + 1) + '{"items":[]}');
    if (mode === 'error') return response.writeHead(403).end('sensitive');
    const row = { outgoing: false, text: 'hello', sender: 'sensitive', qr: 'sensitive' };
    response.end(JSON.stringify(request.method === 'POST'
      ? { chat: { id: -12345 }, messages: [{ ...row, id: 42, date: '2025-01-01T00:00:00Z', chat_id: -12345 }] }
      : { items: [{ ...row, id: 'private_id', timestamp: 1, chat_id: mode === 'wrong' ? '55555@g.us' : '123456@g.us' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const client = await connect(context, { ...telegram, ...whatsapp, MCP_TELEGRAM_URL: url, MCP_WHATSAPP_URL: url });
  const call = (provider, args) => client.callTool({ name: `${provider}_history`, arguments: args });
  assert.equal((await client.listTools()).tools.length, 6);
  for (const args of [{ chat: 'support' }, { chat: 'team', account: 'other' }, { chat: 'team', limit: 21 }]) {
    assert.equal((await call('telegram', args)).isError, true);
  }
  assert.equal(requests.length, 0);
  for (const result of [await call('telegram', { chat: 'team', limit: 2 }), await call('whatsapp', { chat: 'support' })]) {
    assert.equal(JSON.parse(result.content[0].text).messages[0].text, 'hello');
    assert.doesNotMatch(JSON.stringify(result), /sensitive|private_id|-12345"/);
  }
  assert.deepEqual(requests, [
    ['POST', '/v1/users/demo/history', `Bearer ${telegram.MCP_TELEGRAM_TOKEN}`, '{"chat":"-12345","limit":2}'],
    ['GET', '/v1/accounts/other/messages?chat_id=123456%40g.us&limit=10', `Bearer ${whatsapp.MCP_WHATSAPP_TOKEN}`, ''],
  ]);
  for (mode of ['wrong', 'redirect', 'large', 'error']) {
    const result = await call('whatsapp', { chat: 'support' });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, 'History unavailable.');
  }
  assert.equal(requests.length, 6);
});

async function endpoint(context, handle) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const data = request.headers['content-type'] === 'application/json' ? JSON.parse(raw) : raw;
    const result = handle(request, data);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(result));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('writes require separate host credentials and explicit chat grants', () => {
  const config = { ...telegram, MCP_TELEGRAM_PERMISSIONS: '{"team":["send"]}' };
  assert.throws(() => configurations(config));
  assert.throws(() => configurations({ ...config, MCP_APPROVAL_URL: 'https://example.org', MCP_APPROVAL_TOKEN: telegram.MCP_TELEGRAM_TOKEN }));
  assert.throws(() => configurations({ ...telegram, MCP_TELEGRAM_PERMISSIONS: '{"other":["download"]}' }));
});

for (const provider of ['telegram', 'whatsapp']) {
  test(`${provider}: all tools, isolated refs, host approval and ambiguous results`, async context => {
    const isTelegram = provider === 'telegram';
    const prefix = `MCP_${provider.toUpperCase()}_`;
    const target = isTelegram ? '-12345' : '123456@g.us';
    const messageId = isTelegram ? 123 : 'private_id';
    const hostToken = 'h'.repeat(40);
    const requests = [];
    const reviews = [];
    let decision = 'deny';
    const approval = await endpoint(context, (request, data) => {
      assert.equal(request.url, '/approve');
      assert.equal(request.headers.authorization, `Bearer ${hostToken}`);
      assert.equal(data.chat_id, target);
      assert.equal(data.provider, provider);
      reviews.push(data);
      return { approved: decision !== 'deny', nonce: decision === 'wrong' ? 'invalid' : data.nonce, operation_id: crypto.randomUUID() };
    });
    const bridge = await endpoint(context, (request, data) => {
      const url = new URL(request.url, 'http://localhost');
      const route = url.pathname.split('/').at(-1);
      requests.push({ route, data, url });
      if (decision === 'unknown') return {};
      const row = { id: messageId, outgoing: true, text: 'fixture' };
      if (route === 'search') return { messages: [{ ...row, chat_id: -12345, date: '2025-01-01', attachment: {} }] };
      if (route === 'messages') return { items: [{ ...row, chat_id: target, timestamp: 1, media: {} }] };
      if (route === 'media' || route === 'file') return 'file';
      return isTelegram ? { chat: { id: -12345 }, state: 'pending' } : { ok: true };
    });
    const grants = ['download', 'send', 'reply', 'send_file', 'edit', 'delete', 'reaction', 'mark_read', 'mark_unread', 'archive', 'pin'];
    const client = await connect(context, { ...(isTelegram ? telegram : whatsapp),
      [prefix + 'URL']: bridge, [prefix + 'CHATS']: JSON.stringify({ team: target, other: isTelegram ? '456' : '456789@g.us' }),
      [prefix + 'PERMISSIONS']: JSON.stringify({ team: grants, other: ['reply'] }),
      MCP_APPROVAL_URL: approval, MCP_APPROVAL_TOKEN: hostToken });
    const call = (name, args = {}) => client.callTool({ name: `${provider}_${name}`, arguments: { chat: 'team', ...args } });
    assert.equal((await client.listTools()).tools.length, 14);
    const result = await call('search', { query: 'fixture' });
    const [{ ref }] = JSON.parse(result.content[0].text).messages;
    assert.equal(isTelegram ? requests[0].data.query : requests[0].url.searchParams.get('q'), 'fixture');
    assert.equal((await call('reply', { chat: 'other', ref, text: 'no' })).isError, true);
    assert.equal((await call('send', { chat: 'other', text: 'no' })).isError, true);
    assert.equal((await call('send', { confirmed: true, text: 'no' })).isError, true);
    assert.equal(reviews.length, 0);
    for (decision of ['deny', 'wrong']) assert.equal((await call('send', { text: 'no' })).isError, true);
    assert.equal(requests.length, 1);
    decision = 'allow';
    const text = 'example';
    const examples = [{ ref }, { text }, { ref, text }, { filename: 'example.txt', data_base64: 'YQ==' },
      { ref, text }, { ref }, { ref, emoji: 'ok' }, { ref }, {}, { value: false }, { value: true }];
    const routes = isTelegram ? ['file', 'send', 'send', 'sendfile', 'edit', 'delete', 'reaction', 'mark-read', 'mark-unread', 'archive', 'pin']
      : ['media', 'send', 'send', 'send', 'edit', 'delete', 'reaction', 'read', 'unread', 'archive', 'pin'];
    for (const [index, action] of grants.entries()) {
      const response = await call(action, examples[index]);
      assert.equal(response.isError, false, action);
      const { route, data, url } = requests.at(-1);
      assert.equal(route, routes[index]);
      if (action === 'download') {
        assert.equal(url.searchParams.get('message_id'), String(messageId));
        continue;
      }
      assert.equal(reviews.at(-1).action, action);
      assert.deepEqual(reviews.at(-1).args, { chat: 'team', ...examples[index] });
      if (!isTelegram) {
        assert.equal(data.confirmed, true);
        assert.equal(data.chat_id, target);
        assert.equal(data.idempotency_key, JSON.parse(response.content[0].text).operation_id);
      } else if (action === 'send_file') assert.equal(data, 'a');
      else assert.equal(data.chat, target);
    }
    decision = 'unknown';
    const unknown = await call('send', { text });
    assert.equal(JSON.parse(unknown.content[0].text).status, 'outcome_unknown');
    assert.equal(requests.length, 13);
  });
}

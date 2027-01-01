import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { actions } from './bridges.js';
import { inputs } from './actions.js';

const hash = value => createHash('sha256').update(value).digest();
const review = z.strictObject({
  nonce: z.string().uuid(), provider: z.enum(['telegram', 'whatsapp']),
  account: z.string().min(1).max(80), action: z.enum(actions), chat_id: z.string().min(1).max(80),
  message_id: z.union([z.string().max(600), z.number().int()]).optional(), args: z.object({}).passthrough(),
});

export function approvalServer(token, confirm) {
  if (!/^[!-~]{32,4096}$/.test(token ?? '')) throw new Error('Missing approval credential');
  const expected = hash(`Bearer ${token}`);
  let busy = false;
  return createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('content-type', 'application/json');
    if (request.method !== 'POST' || request.url !== '/approve' || request.headers.origin !== undefined ||
        request.headers['content-type'] !== 'application/json' || !timingSafeEqual(expected, hash(request.headers.authorization ?? ''))) {
      return response.writeHead(403).end('{}');
    }
    if (busy) return response.writeHead(409).end('{}');
    busy = true;
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(40000)]);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 360000) throw new Error('Oversized request');
        chunks.push(chunk);
      }
      const data = review.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      data.args = z.strictObject({ chat: z.string().max(40), ...inputs[data.action] }).parse(data.args);
      if (data.args.ref && !data.message_id) throw new Error('Missing target');
      if (data.action === 'send_file') {
        const bytes = Buffer.from(data.args.data_base64, 'base64');
        data.args = { chat: data.args.chat, filename: data.args.filename, bytes: bytes.length, sha256: hash(bytes).toString('hex') };
      }
      const approved = await confirm(data, signal);
      signal.throwIfAborted();
      response.end(JSON.stringify({ nonce: data.nonce, approved: approved === true, operation_id: randomUUID() }));
    } catch {
      response.writeHead(400).end('{}');
    } finally {
      busy = false;
    }
  });
}

async function prompt(data, signal) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const code = randomUUID().slice(0, 8);
    const preview = JSON.stringify(data, null, 2).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, character => `\\u{${character.codePointAt(0).toString(16)}}`);
    console.log('\nUntrusted request data:\n' + preview);
    console.log('Delete affects everyone. Replies may send read receipts. Only approve files with a verified hash.');
    return await terminal.question(`Approve ${data.action}: type ${code} or Enter to deny: `, { signal }) === code;
  } finally {
    terminal.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Trusted interactive terminal required');
  approvalServer(process.env.MCP_APPROVAL_TOKEN, prompt).listen(3099, '127.0.0.1', () => console.log('Listening on 127.0.0.1:3099'));
}

import { z } from 'zod';
import { randomUUID } from 'node:crypto';

export const actions = ['send', 'reply', 'send_file', 'edit', 'delete', 'reaction', 'mark_read', 'mark_unread', 'archive', 'pin'];
const token = z.string().regex(/^[!-~]{32,4096}$/);

const identifiers = {
  telegram: z.string().regex(/^-?[1-9]\d*$/).refine(value => Number.isSafeInteger(Number(value))),
  whatsapp: z.string().regex(/^(?:\d{5,20}@(s\.whatsapp\.net|lid)|\d{5,25}(?:-\d{5,20})?@g\.us)$/),
};

function origin(value) {
  const url = new URL(value);
  const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) throw new Error('Invalid origin');
  return url.origin;
}

export function configurations(env) {
  const configs = [];
  for (const [provider, identifier] of Object.entries(identifiers)) {
    const prefix = `MCP_${provider.toUpperCase()}_`;
    if (!Object.keys(env).some(key => key.startsWith(prefix))) continue;
    const chats = z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/), identifier)
      .parse(JSON.parse(env[prefix + 'CHATS']));
    if (!Object.keys(chats).length) throw new Error('No chats');
    const permissions = z.record(z.string(), z.array(z.enum(['download', ...actions])))
      .parse(JSON.parse(env[prefix + 'PERMISSIONS'] ?? '{}'));
    const grants = new Map(Object.entries(permissions));
    for (const alias of grants.keys()) if (!Object.hasOwn(chats, alias)) throw new Error('Unknown alias');
    const writes = [...grants.values()].some(list => list.some(action => action !== 'download'));
    configs.push({
      grants, refs: new Map(),
      approval: writes ? { base: origin(env.MCP_APPROVAL_URL), token: token.parse(env.MCP_APPROVAL_TOKEN) } : null,
      provider, chats: new Map(Object.entries(chats)),
      base: origin(env[prefix + 'URL']),
      account: z.string().regex(/^[A-Za-z0-9_-]+$/).max(provider === 'telegram' ? 64 : 80).parse(env[prefix + 'ACCOUNT']),
      token: token.parse(env[prefix + 'TOKEN']),
    });
  }
  if (!configs.length) throw new Error('No providers');
  if (configs.some(config => config.token === env.MCP_APPROVAL_TOKEN || config.base === config.approval?.base)) throw new Error('Separate approval service required');
  return configs;
}

async function readBytes(response, maximum, json = true) {
  if (response.status !== 200 || (json && !/^application\/json\b/i.test(response.headers.get('content-type')))) {
    await response.body?.cancel();
    throw new Error('Unexpected response');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maximum) throw new Error('Response too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function request(config, path, signal, { body, binary, download, approval } = {}) {
  const options = { headers: { authorization: `Bearer ${config.token}` }, redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(approval ? 45000 : 10000)]) };
  if (body || binary) {
    options.method = 'POST';
    options.headers['content-type'] = binary ? 'application/octet-stream' : 'application/json';
    options.body = binary ?? JSON.stringify(body);
  }
  const response = await fetch(config.base + path, options);
  if (download) return (await readBytes(response, 262144, false)).toString('base64');
  return JSON.parse((await readBytes(response, approval ? 4096 : 1048576)).toString('utf8'));
}

export async function history(config, { chat, limit = 10, query }, signal) {
  const target = config.chats.get(chat);
  if (!target) throw new Error('Not allowed');
  const telegram = config.provider === 'telegram';
  const data = telegram
    ? await request(config, `/v1/users/${config.account}/${query ? 'search' : 'history'}`, signal, { body: { chat: target, limit, query } })
    : await request(config, `/v1/accounts/${config.account}/messages?` + new URLSearchParams({ chat_id: target, limit, ...(query && { q: query }) }), signal);
  if (telegram && !query && data.chat?.id !== Number(target)) throw new Error('Unexpected chat');
  const rows = telegram ? data.messages : data.items;
  if (!Array.isArray(rows) || rows.length > limit) throw new Error('Unexpected history');
  const messages = rows.map(row => {
    if (row.chat_id !== (telegram ? Number(target) : target) || typeof row.text !== 'string' ||
        typeof row.outgoing !== 'boolean') throw new Error('Unexpected message');
    const time = telegram ? Date.parse(row.date) : row.timestamp * 1000;
    const attachment = Boolean(telegram ? row.attachment : row.media);
    const ref = randomUUID();
    if (telegram ? !Number.isSafeInteger(row.id) || row.id <= 0 : typeof row.id !== 'string' || !/^[A-Za-z0-9_-]{1,600}$/.test(row.id)) throw new Error('Unexpected id');
    if (config.refs.size >= 1000) config.refs.delete(config.refs.keys().next().value);
    config.refs.set(ref, { chat, id: row.id, attachment, outgoing: row.outgoing, expires: Date.now() + 900000 });
    return { ref, attachment, date: new Date(time).toISOString(), outgoing: row.outgoing,
      text: row.text.slice(0, 4096), truncated: row.text.length > 4096 };
  });
  return { chat, messages: messages.sort((left, right) => left.date.localeCompare(right.date)) };
}

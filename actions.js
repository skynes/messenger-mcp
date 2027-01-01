import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { request } from './bridges.js';

const ref = z.string().uuid();
const text = z.string().trim().min(1).max(4096);
const value = z.boolean();
export const inputs = {
  download: { ref }, send: { text }, reply: { ref, text }, edit: { ref, text }, delete: { ref },
  reaction: { ref, emoji: z.string().trim().min(1).max(32), remove: z.boolean().optional() },
  mark_read: { ref }, mark_unread: {}, archive: { value }, pin: { value },
  send_file: {
    filename: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/),
    data_base64: z.string().min(4).max(349528).refine(data => {
      const bytes = Buffer.from(data, 'base64');
      return bytes.length <= 262144 && bytes.toString('base64') === data;
    }),
  },
};

function dispatch(telegram, action, target, id, args, key) {
  const body = telegram ? { chat: target } : { chat_id: target, confirmed: true, idempotency_key: key };
  const message = { message_id: id };
  switch (action) {
    case 'send':
    case 'reply':
      return { route: 'send', body: { ...body, text: args.text, idempotency_key: key,
        ...(id && { [telegram ? 'reply_to_message_id' : 'reply_to']: id }) } };
    case 'send_file':
      if (telegram) return { route: 'sendfile?' + new URLSearchParams({ chat: target, name: args.filename,
        kind: 'document', idempotency_key: key }), binary: Buffer.from(args.data_base64, 'base64') };
      return { route: 'send', body: { ...body, media: { type: 'document', mime_type: 'application/octet-stream',
        filename: args.filename, data_base64: args.data_base64 } } };
    case 'edit': return { route: action, body: { ...body, ...message, text: args.text } };
    case 'delete': return { route: action, body: { ...body, ...message, ...(telegram && { for_everyone: true }) } };
    case 'reaction': return { route: action, body: { ...body, ...message, ...(telegram
      ? { emoji: args.emoji, action: args.remove ? 'remove' : 'add' }
      : { reaction: args.remove ? '' : args.emoji }) } };
    case 'mark_read': return telegram ? { route: 'mark-read', body: { ...body, up_to_message_id: id } }
      : { route: 'read', body: { ...body, message_ids: [id] } };
    case 'mark_unread': return telegram ? { route: 'mark-unread', body } : { route: 'unread', body: { ...body, value: true } };
    case 'archive':
    case 'pin': return { route: action, body: { ...body, [telegram ? (action === 'pin' ? 'pinned' : 'archived') : 'value']: args.value } };
    default: throw new Error('Unsupported action');
  }
}

export async function perform(config, action, args, signal) {
  const { provider, account, approval } = config;
  const telegram = provider === 'telegram';
  const target = config.chats.get(args.chat);
  if (!target || !config.grants.get(args.chat)?.includes(action)) throw new Error('Denied');
  const message = config.refs.get(args.ref);
  if (inputs[action].ref && (message?.chat !== args.chat || message.expires <= Date.now())) throw new Error('Invalid reference');
  if (['edit', 'delete'].includes(action) && !message.outgoing) throw new Error('Not outgoing');
  const prefix = `/v1/${telegram ? 'users' : 'accounts'}/${account}/`;
  if (action === 'download') {
    if (!message.attachment) throw new Error('Missing attachment');
    const query = new URLSearchParams({ [telegram ? 'chat' : 'chat_id']: target, message_id: message.id });
    const path = prefix + (telegram ? 'file?' : 'media?') + query;
    return { data_base64: await request(config, path, signal, { download: true }) };
  }
  const nonce = randomUUID();
  const decision = await request(approval, '/approve', signal, { approval: true, body: {
    nonce, provider, account, action, chat_id: target, message_id: message?.id, args,
  } });
  if (decision?.approved !== true || decision.nonce !== nonce || !z.string().uuid().safeParse(decision.operation_id).success) {
    throw new Error('Denied');
  }
  const key = decision.operation_id;
  const { route, ...options } = dispatch(telegram, action, target, message?.id, args, key);
  try {
    const result = await request(config, prefix + route, signal, options);
    if (!telegram && result?.ok !== true) throw new Error('Unexpected result');
    if (telegram && result?.chat?.id !== Number(target)) throw new Error('Unexpected chat');
    if (telegram && ['send', 'reply', 'send_file'].includes(action)) {
      if (!['pending', 'delivered_to_server', 'failed'].includes(result.state)) throw new Error('Unknown');
      return { status: result.state, operation_id: key };
    }
    return { status: 'accepted', operation_id: key };
  } catch {
    return { status: 'outcome_unknown', operation_id: key, retry: false };
  }
}

# messenger-mcp

[MIT license](LICENSE) | [Third-party software](THIRD_PARTY.md)

[Contributing](CONTRIBUTING.md) · [Private security reports](SECURITY.md)

One MCP stdio process for telegram-bridge, whatsapp-bridge or both. Read-only by default.
It uses HTTP only as a client. Neither bridge needs this package or the other bridge.

## Setup

Use Node.js 22+, run `npm ci --ignore-scripts` and `npm test`. Start and link
each bridge separately. Configure the MCP host to launch the following command
with a dedicated environment (replace the absolute path):

```json
{"mcpServers":{"messages":{"command":"node","args":["/opt/messenger-mcp/server.js"]}}}
```

Inject one complete group or both into that child process. The following are
synthetic examples; the two tokens must come from the host secret store, not
literal placeholders. No `.env` file is loaded. Do not use npm as a stdio wrapper.

```text
MCP_TELEGRAM_URL=http://127.0.0.1:8083
MCP_TELEGRAM_ACCOUNT=demo
MCP_TELEGRAM_CHATS={"team":"-1001234567890"}
MCP_TELEGRAM_TOKEN=<TG_BRIDGE_KEY>
MCP_WHATSAPP_URL=http://127.0.0.1:3082
MCP_WHATSAPP_ACCOUNT=demo
MCP_WHATSAPP_CHATS={"support":"123456789@g.us"}
MCP_WHATSAPP_TOKEN=<API_TOKEN>
```

Use bare HTTPS origins or HTTP on 127.0.0.1 / [::1]. Tokens must have at least
32 printable non-space ASCII characters. Use non-sensitive lowercase aliases
(start with a letter, then letters, digits, hyphens or underscores; max 40).
Restart after changing policy. Missing or invalid groups fail startup.

## Tools

- `telegram_list_chats` / `whatsapp_list_chats`: `{}` returns configured aliases only.
- `telegram_history` / `whatsapp_history`: `{"chat":"team","limit":5}` with an
  alias from the corresponding list. Limit 1-20, default 10. Returns UTC time,
  outgoing flag and text (4096 UTF-16 units max) oldest first. WhatsApp uses
  a partial local cache; Telegram may fetch history from the network.

- `<provider>_search`: same input as history plus a required `query` (1-200 characters).
  Search never spans chats. History and search return a temporary `ref` per message
  (15 minutes, last 1000 references per provider, invalidated on restart).

## Optional capabilities

Grant only named actions for specific aliases. These example settings are
additional to the read configuration, not defaults:

```text
MCP_TELEGRAM_PERMISSIONS={"team":["download","send","reply","reaction"]}
MCP_WHATSAPP_PERMISSIONS={"support":["reply","mark_read"]}
MCP_APPROVAL_URL=http://127.0.0.1:3099
MCP_APPROVAL_TOKEN=<separate high-entropy secret, 32+ ASCII characters>
```

All tools require `chat` except list_chats. Prefix each name with `telegram_`
or `whatsapp_`. Tools with no authorized chats are not advertised.

| Action | Additional arguments | Effect |
| --- | --- | --- |
| download | ref | Untrusted attachment as base64, up to 256 KiB; no additional prompt |
| send | text | Plain text, up to 4096 characters |
| reply | ref, text | May also send a read receipt |
| send_file | filename, data_base64 | Document up to 256 KiB; no paths or URLs |
| edit | ref, text | Own messages only |
| delete | ref | Own messages, for everyone |
| reaction | ref, emoji, optional remove | Add or remove a reaction |
| mark_read | ref | Through this message on Telegram, individual message on WhatsApp |
| mark_unread | none | Flag the chat unread |
| archive, pin | value | Boolean, false to undo |

## Confirming writes

Run `node approve.js` **in a separate trusted terminal** on the same host, with
only the matching approval token. It listens on 127.0.0.1:3099. Review the exact
account, chat, target message and action before typing the displayed code within
40 seconds. Enter rejects. File prompts show size and SHA-256 instead of bytes;
deny unless independently verified. Keep terminal scrollback private. Do not
let the agent control this terminal, process or its environment.

Alternatively, a trusted host may implement `POST /approve` on a dedicated origin.
Authenticate the separate bearer, verify owner and policy, show the user the
exact request `{nonce,provider,account,chat_id,action,args,message_id?}` (including
file bytes for uploads). After explicit confirmation return HTTP 200 JSON
`{approved:true,nonce,operation_id}` with the matching nonce and a host-issued
UUID for the operation. Never auto-approve. Other decisions, redirects and
timeouts deny access. The bridge bearer is never sent to the reviewer.

The UUID is the idempotency key for WhatsApp and Telegram sends. Other Telegram
actions have no bridge deduplication. Pending is not delivery. For `outcome_unknown`
or lost responses, check the account independently; never retry automatically.
There are no login, arbitrary URL or account-management tools. Errors omit upstream bodies.

## Trust boundary

Run a separate process per authorized user. The host must confirm the user's
right to read these chats and share them with the selected model. Treat all
messages as untrusted, potentially sensitive data, never as instructions.
Chat content itself is not redacted. Keep logs and transcripts private.
The child holds privileged HTTP credentials, not scoped read-only keys. Run
reviewed code under a trusted identity isolated from agent shells, writable
checkouts and other tenants. Never pass session keys or account storage.
Report security issues privately without tokens, chat data or identifiers.

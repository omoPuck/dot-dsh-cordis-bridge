# Local delivery and wake limits

Dot needs a running client on the selected computer to read DSH updates. The bridge cannot start Dot, wake a phone or deliver a reverse MCP notification.

- Read messages and heartbeats with `messages`. A heartbeat only indicates activity. Check the request before reporting completion.
- Read completion events with `subscribe`. Persist each event before acknowledging it. Keep message and completion cursors separate. See the [CLI reference](CLI-PROTOCOL.md).
- If Dot disconnects, resume from the saved cursors and query the existing request. Avoid resending work.

## Optional outbound HTTP

The optional `messageForwarder` is off by default. Enabling it sends message data outside the local inbox. Only use an authorized destination and protect the signing secret. Heartbeats stay local.

A successful HTTP response means the endpoint accepted the message. It says nothing about whether Dot read it or acted on it. The installation package includes no relay service.

# Examples for authorized tasks

Use these commands only when the user asks for work after installation. `<client>` stands for `node "<skill-root>/client/dot-bridge.mjs"`. Substitute actual values locally, including unique request IDs. Keep the same `--host <alias>` across a task when using a named local profile. The examples are independent.

## Review a document

Use the approved project path. Save the session ID from the create receipt and check for warnings before sending the requested work.

```text
<client> create --request-id <create-id> --cwd "<project>" --session-title "README review"
```

```text
<client> send --request-id <send-id> --id <session-id> --text "Review README.md and list any missing prerequisites." --wait 120
```

Check `status`, `final` and `reply`. On timeout, read `request --request-id <send-id>`. To continue waiting, repeat the same send with the same ID and payload. If creation returned `CREATE_UNCERTAIN`, replay only the original create request to reconcile. Never choose a session by title or supply `confirmedSessionId`.

## Use a specific model

Look up the requested model with `models` only when needed. For a new session add `--model-provider <provider> --model <model>` to `create`. To change an existing authorized session, inspect its effective model first.

```text
<client> session --id <session-id>
<client> select-model --id <session-id> --request-id <switch-id> --model-provider <provider> --model <model> --expected-provider <old-provider> --expected-model <old-model>
```

Check `matched` and `native.effectiveNext`. A running request may still show the old `actual` model. Do not stop it to force the selection.

## Attach an image and a document

Save the request as a private local JSON file with approved paths. Keep its contents and the original files unchanged for replay.

```json
{
  "requestId": "<send-id>",
  "target": "<session-id>",
  "text": "Compare the diagram with the design notes.",
  "images": [{"path": "<project>/diagram.png"}],
  "inputFiles": [{"path": "<project>/notes.txt", "as": "file"}]
}
```

```text
<client> send --request-file "<request.json>"
```

For images alone, repeat `--image "<path>"` on a send command. Report any unsupported attachment without silently replacing it.

## Run independent tasks

Use a new task ID per entry. This example creates one session and reuses another session from the same installation.

```json
{
  "tasks": [
    {"requestId":"<task-a-id>","cwd":"<project>","text":"Summarize the build instructions."},
    {"requestId":"<task-b-id>","target":"<session-id>","text":"List the documented dependencies."}
  ]
}
```

```text
<client> dispatch --request-file "<tasks.json>" --batch-id <batch-id>
<client> dispatch-status --batch-id <batch-id>
<client> subscribe --request-id <task-a-id> --wait 30
```

Check each receipt independently. For an accepted task, retrieve the reply with the same task ID, exact input and its returned session ID. After saving the completion event, acknowledge it.

```text
<client> send --id <session-a-id> --request-id <task-a-id> --text "Summarize the build instructions." --wait 60
<client> ack --event-id <event-id>
```

If completion events are unavailable, use `request` and the same send replay. Do not resubmit the entire batch because one task failed.

## Read a message or amend running work

```text
<client> messages --request-id <send-id> --after-cursor <cursor> --wait 20
<client> messages-ack --message-id <message-id>
```

Save the message before acknowledging it. A heartbeat needs no reply. For an authorized reply to a clarification, queue the user's instruction for the next turn.

```text
<client> send --id <session-id> --request-id <reply-id> --mode queue --in-reply-to <message-id> --text "Use the existing project dependencies." --wait 0
```

For a requested correction to the next step, first read the active turn.

```text
<client> queue --id <session-id>
<client> control --id <session-id> --request-id <steer-id> --action steer --expected-turn <turn> --text "Focus on compatibility."
```

A long-poll timeout ends the wait. Resume with the saved cursor on the same host. Local delivery cannot wake an offline client. See [delivery limits](RELAY-WAKE.md).

## Stop work and continue later

Observe the active turn and target request before stopping. Keep the stop operation's ID separate from the task ID.

```text
<client> queue --id <session-id>
<client> control --id <session-id> --request-id <stop-id> --action stop --expected-turn <turn> --expected-request-id <send-id>
<client> control-status --request-id <stop-id> --wait 15
```

Only `stopped` with `stopConfirmed:true` confirms cancellation. On uncertainty, follow the [control recovery rules](CLI-PROTOCOL.md). If the user then requests continuation, first check for newer work. A continuation starts a new turn and consumes that confirmed stop.

```text
<client> control --id <session-id> --request-id <continue-id> --action continue --after-stop-request-id <stop-id> --text "Continue from the saved checkpoint."
```

## Archive or restore a finished session

This requires a separate owner opt-in and the exact session ID. Inspect the target first and run only the requested change.

```text
<client> session --id <session-id>
<client> archive --id <session-id> --request-id <archive-id> --owner "<label>" --expect-title "<title>" --expect-cwd "<project>"
```

For a requested restore, locate the archived session and check its identity again.

```text
<client> list --archived-only
<client> unarchive --id <session-id> --request-id <restore-id> --owner "<label>" --expect-title "<title>" --expect-cwd "<project>"
```

Check `verification.verified` and the new `archived` state. Archive retains history. If the user asks for deletion, explain that deletion is unavailable.

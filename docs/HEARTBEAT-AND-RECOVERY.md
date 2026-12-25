# Check progress and recover interrupted requests

Installation needs no test session or model call. For an existing task, run the commands below from the package root on the [original host](MULTI-HOST-PAIRING.md). Replace placeholders with the IDs from your receipts. For each new operation, generate a distinct request ID, such as a UUID, and keep it for recovery.

## Check a sent task

```powershell
node .\client\dot-bridge.mjs request --request-id '<send-id>'
node .\client\dot-bridge.mjs messages --request-id '<send-id>' --wait 30
```

A client timeout ends the wait. The task can keep running. Check `request` again before sending anything else. For a completed text reply, look for `state: "completed"` and `final: true`, then read `reply`. For an aborted or failed turn, inspect `turnReasonKind` and `errorCode`. Treat partial text as unfinished.

A message with `heartbeat: true` means DSH observed that request in an active turn. Keep `reportToUser: false` messages internal. A heartbeat can contain a short excerpt of visible assistant text. The default check interval is 30 seconds. Busy or unavailable sessions can miss checks. If progress is unclear, inspect `heartbeat.timerRunning`, `lastTickAt` and `lastErrorCode` in `status`.

Heartbeats stay in the local inbox and never go to the optional HTTP forwarder. A client must poll to receive them. Neither a heartbeat nor a completion event [wakes an offline Dot](../skill/dsh-dot-bridge/references/RELAY-WAKE.md).

Use `messages` for progress and questions, and `subscribe` for completion events. After processing an item, acknowledge it with `messages-ack --message-id` or `ack --event-id` respectively. On reconnect, resume each stream with its own `--after-cursor` and deduplicate by ID. Retention is bounded.

## Recover a session creation

- If `created: true` comes with a warning, keep the returned session ID. Repeating `create` with the original request ID and parameters can finish outstanding setup without creating another session.
- For `CREATE_UNCERTAIN`, repeat the original `create` unchanged to check its recorded outcome. Never guess from the title, pick a candidate or start over with a new request ID. If the result remains uncertain, stop before sending work.
- Quick install authorizes only sessions created by this installation in the approved project. It rejects `confirmedSessionId` with `TARGET_DENIED`, even if a generic recovery hint suggests it. Keep `sessionScopeId` intact.
- For `CREATE_STATE_MISMATCH`, check the original profile and workspace. The bridge cannot verify that the recorded session still exists at the expected location.

## Stop a turn and continue later

Use `stop` only when the owner wants to cancel the active turn. First read `queue` and check `activeTurn.turn` and `activeTurn.userRequestIds`. Supply that turn number and the intended send ID. If they change, inspect the session again.

```powershell
node .\client\dot-bridge.mjs queue --id '<session-id>'
node .\client\dot-bridge.mjs control --action stop --id '<session-id>' --request-id '<stop-id>' --expected-turn '<turn-number>' --expected-request-id '<send-id>'
node .\client\dot-bridge.mjs control-status --request-id '<stop-id>'
```

Wait for `stopConfirmed: true`. This requires DSH to accept the cancellation and the bridge to observe the turn end as aborted. A pending cancellation or an unrelated abort cannot authorize continuation.

`stop` preserves queued work, which may run first. `continue` sends a new prompt and may incur model charges. DSH cannot pause and resume a turn through this bridge.

```powershell
node .\client\dot-bridge.mjs control --action continue --id '<session-id>' --request-id '<continue-id>' --after-stop-request-id '<stop-id>' --text '<next instruction>'
```

| Result | Next step |
| --- | --- |
| `STOP_NOT_CONFIRMED` | Read `control-status` with the stop ID. Do not continue until the stop is confirmed. |
| `CONTINUE_STALE_STOP` | Check for newer work or input queued after the stop. Reassess the current turn. |
| `CONTINUE_ALREADY_ATTEMPTED` or `CONTROL_PROMPT_UNCERTAIN` | Read `control-status` with the original continuation ID. Only one continuation attempt is allowed per stop. Replaying an uncertain prompt with the same ID checks whether DSH received it without resending it. |

## Check a marker in an existing reply

`verify-history --id '<session-id>' --marker '<text>'` reads local history and session state. The latest user message containing the marker must be followed by a final assistant text containing that marker, with no intervening user input. The session must also be idle and its sequence number must cover the history read. Increase `--limit` if the marker falls outside the window.

These two reads can race with new input. Use the request receipt to determine how the turn ended. Keep output private because it may contain titles and message text.

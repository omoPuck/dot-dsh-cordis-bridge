# Archive or restore a session

Archiving hides a session from the default list and preserves its history. Restoring it makes it visible again. Archiving removes the session's pin, which you must restore separately. The bridge cannot delete sessions.

Quick install leaves archive commands disabled. To tidy up an individual session, you can use DSH Desktop directly. Enabling archive commands does not expand access beyond sessions created by this installation in the authorized project.

## Enable archive commands manually

Back up the desktop profile before editing it. In `<DSH_HOME>/profiles/desktop/cordis.patch.yml`, add the following under the existing `dsh-dot-bridge` plugin's `config`, alongside `sessionScopeId`. Preserve the scope, workspace roots and deny lists.

```yaml
sessionManagement:
  enabled: true
  ownerIdentity: '<owner-label>'
```

Choose a nonempty local label of up to 80 characters. The label confirms intent and appears in the response. Authentication still uses the local bridge token. Never put a token or password in `ownerIdentity`.

Reopen DSH when idle. Run `node .\client\dot-bridge.mjs status` from the package root. Under `sessionManagement`, check `enabled`, `archiveSupported`, `unarchiveSupported` and `store.available`. All four must be true. To disable the commands, remove the `sessionManagement` section and reload the profile.

Quick install refuses to replace a customized plugin block (`EXISTING_INSTALL`). Keep the changes in your [local configuration](../skill/dsh-dot-bridge/references/CONFIG.md) and use `status` to check the running bridge.

## Archive an idle session

Use the full session ID from the creation receipt or `list`. Check the selected [host](MULTI-HOST-PAIRING.md), title, project directory and active work before changing anything. Replace the placeholders with local values.

```powershell
node .\client\dot-bridge.mjs list --include-archived
node .\client\dot-bridge.mjs session --id '<session-id>'
```

Use a distinct `--request-id`, such as a UUID, for each operation. The optional title and directory checks prevent a change if either value has drifted.

```powershell
node .\client\dot-bridge.mjs archive --id '<session-id>' --owner '<owner-label>' --expect-title '<exact-title>' --expect-cwd '<project-path>' --request-id '<archive-request-id>'
```

Exit `0` with `verified: true` and `archived: true` confirms the native archive state. If the session was already archived, `changed` is false. You can still read the history. Sending work or changing a turn returns `SESSION_ARCHIVED` until you restore the session.

## Restore a session

```powershell
node .\client\dot-bridge.mjs list --archived-only
node .\client\dot-bridge.mjs unarchive --id '<session-id>' --owner '<owner-label>' --request-id '<restore-request-id>'
```

Check for `verified: true` and `archived: false`. Restoring a session sends no prompt.

## Handle a refusal or uncertain result

| Result | Next step |
| --- | --- |
| `SESSION_ACTIVE` | Wait for the turn, job or subagent to finish. Check for armed schedules. Archive never cancels work. A step that starts between the activity check and the archive write can still finish. |
| `TARGET_DENIED` or a title, directory or owner mismatch | Recheck the selected host and session. Keep the existing access restrictions. |
| `SESSION_MANAGEMENT_DISABLED` | Check the local label, `enabled` and `configError`. A missing label or invalid setting disables the commands. |
| `SESSION_MANAGEMENT_STORE_UNAVAILABLE` | Check permissions and preserve the operation store. Do not delete or edit it. |
| Lost response, `verified: false` or uncertain state | Read `session --id` again. If the original change is still wanted and its outcome is unknown, repeat the identical command and request ID. Recovery can retry a pending write once. A completed operation only reports the current state on replay. |

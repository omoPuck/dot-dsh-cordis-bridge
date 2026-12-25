# Choose a computer and DSH profile

Run the client on the computer that owns the session. Each bridge listens on `127.0.0.1`. A remote Dot needs an existing connection to an agent on that computer. The bridge provides no network discovery, remote connection or [background wake](../skill/dsh-dot-bridge/references/RELAY-WAKE.md).

## Choose the computer first

1. Follow [quick install](../README.en.md) on each computer you want to use. Authorize one existing project on each. Only sessions created by that installation are in scope.
2. Select the connected computer in your agent. Run the following from the extracted package on that computer.

```powershell
node .\client\dot-bridge.mjs hosts
node .\client\dot-bridge.mjs status --host local
```

Check the selected row for `online: true` and compare its `hostId` with `hostInfo.hostId` in the status result. Check `localHealth.project` for the authorized project. The `hosts` command can succeed even if a host is offline. Read that row's `reasonCode` before proceeding.

## Choose a local profile if needed

Use `--host` only to select a bridge data directory **on the current computer**. The default alias `local` uses `DSH_DOT_BRIDGE_DIR` or `<DSH_HOME>/data/dot-dsh-bridge`.

For additional profiles, create a private, regular file at `<DSH_HOME>/data/dot-dsh-bridge-hosts.json` or point `DSH_DOT_HOSTS_FILE` to one. Replace the placeholder with an absolute path to the other profile's bridge data directory.

```json
{
  "hosts": [
    { "alias": "lab", "dataDir": "<absolute-bridge-data-directory>" }
  ]
}
```

Run `hosts` again. To pin the profile, verify its identity locally, then add the exact `hostId` to the same entry. Use the alias on every command for that profile.

```powershell
node .\client\dot-bridge.mjs status --host lab
```

Stop if `hostIdMatchesPin` is false, the alias is missing or the client reports `HOST_IDENTITY_MISMATCH`. Check the registry and selected profile before continuing. Never switch computers automatically.

Keep each session ID, request ID, batch, event cursor and artifact with its original host. Reusing a request ID on another host can start a second task. Copying a bridge data directory duplicates the host identity without migrating native sessions.

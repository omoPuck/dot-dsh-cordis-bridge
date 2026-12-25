# Development

## Offline checks

Run from the source checkout on Windows with Node.js 24 or 22 and PowerShell 7. The tests use synthetic profiles and loopback services. Keep test logs outside the repository. The installation ZIP omits these tests and this page.

```powershell
$tests = (Get-ChildItem -LiteralPath test -Filter '*selftest.mjs').FullName
foreach ($file in ($tests + @('test/independent-edges.mjs', 'test/verify-history-regression.mjs'))) {
    node $file
    if ($LASTEXITCODE) { throw "Failed $file" }
}
node test/quick-install-selftest.mjs --rollback
if ($LASTEXITCODE) { throw 'Rollback check failed' }
pwsh -NoProfile -File test/install-selftest.ps1
if ($LASTEXITCODE) { throw 'Installer check failed' }
node scripts/check-release.mjs
```

To check an extracted ZIP, pass `--package <directory>` to `test/quick-install-selftest.mjs`. For DSH integration, add `--official <directory>` pointing to a local Node project with the DSH 0.3.0-rc.2 versions of `@deepseek-ai/dsh-session-query`, `@deepseek-ai/dsh-api-settings-controller`, `@deepseek-ai/dsh-agent`, `@deepseek-ai/dsh-api-session-controller` and their matching `@deepseek-ai/cordis`. This uses synthetic provider responses.

## Packaging

Use the `files[].path` list from `node scripts/check-release.mjs --runtime` to archive a clean commit. Extract the ZIP, compare every file to that list and run the same check from the extracted directory. Release checks are separate from installation.

## Compatibility decisions

- A conversation page may omit events required for safe control. When the [legacy inspector](https://github.com/deepseek-ai/deepseek-harness/blob/639ed015397290b3745d163aafe02ffee4aa3f84/packages/api/session-controller/src/index.ts#L229) is absent, read a complete [passive observation](https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/session-query/session-query/src/observation.ts) and release it. Fail closed if the snapshot is unavailable.
- [Model discovery](https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/api/settings-controller/src/models.ts) can contact providers. Installation checks only local capabilities. Explicit session changes use the [agent selector](https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/core/agent/src/model-selection.ts#L113) because the [controller command](https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/api/session-controller/src/commands.ts#L165) saves a deployment default.
- A workspace can contain unrelated conversations. Binding access to this installation's create receipts protects those conversations even when a history listing is incomplete.

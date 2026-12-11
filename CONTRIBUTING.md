# Contributing

Use Node.js 22, install from `package-lock.json` with `npm ci --ignore-scripts`, and run:

```sh
npm run typecheck
npm run lint
npm test
npm run package
```

Use synthetic prompts, placeholder paths and reserved example domains in tests. Do not commit Agent histories, vault indexes, credentials, private service hosts, screenshots of personal notes or real-data test logs. Default tests must not depend on a contributor's personal vault.

Keep platform parsing in adapters and shared synchronization logic in core. Preserve read-only source access, asset retention, explicit cleanup, resource budgets and unload behavior. Add meaningful regression coverage for changes. Do not disable lint rules simply to pass checks.

Keep the English and Chinese README consistent. Document platform testing honestly, distinguishing actual host checks from fixtures and user reports. Follow the Obsidian developer policies and plugin guidelines before preparing a release.

# Preparing a release

This repository does not publish automatically. Creating a GitHub Release or submitting to the Community Directory requires a maintainer action.

1. Review the changes and ensure no private data is included.
2. Check that `manifest.json`, `package.json`, `package-lock.json` and `versions.json` agree on the release version and minimum Obsidian version.
3. Run installation, type checking, lint, fixture tests and packaging from a clean checkout.
4. Test installation using only `main.js`, `manifest.json` and `styles.css` in a disposable vault.
5. Commit the reviewed source. Create a GitHub Release whose tag exactly matches the manifest version, with no `v` prefix.
6. Attach `main.js`, `manifest.json` and `styles.css` individually. Also attach the plugin ZIP; it includes license notices and the optional diagnostic worker.
7. For initial Community Directory submission, follow the official account-linking and ownership process. The default branch's manifest must match the intended release.

The compiled worker executes only this project's bundled code. Do not add runtime downloads or install steps. Preserve project and third-party license notices in all distributed forms.

Official references:

- https://docs.obsidian.md/Plugins/Releasing/Submit%20your%20plugin
- https://docs.obsidian.md/community-directory/set-up-and-claim
- https://docs.obsidian.md/community-directory/requirements
- https://docs.obsidian.md/Reference/Manifest

Before switching to an older official review tool, run `npm run review:prepare`. The tools can use incompatible formats for one generated API cache. The command removes only that cache and does not change rules or declarations.

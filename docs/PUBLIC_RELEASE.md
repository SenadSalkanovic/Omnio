# Publishing OblakNest on GitHub

Publish from the reviewed public source repository. It should contain the
license and notices, lockfiles, source, editable artwork and build instructions.
Check the files in the commit with `git ls-tree -r --name-only HEAD`. Git ignores
new local files covered by `.gitignore` and still retains previously committed
files in history. Use a clean public history when the development repo contains
private deployment records or unrelated files.

Create an empty GitHub repository, then add its URL in the public checkout:

```sh
git remote add origin https://github.com/YOUR-ACCOUNT/oblaknest.git
git push -u origin main
```

Use GitHub’s import instructions for alternate authentication or the GitHub CLI.
[Adding locally hosted code to GitHub](https://docs.github.com/en/migrations/importing-source-code/using-the-command-line-to-import-source-code/adding-locally-hosted-code-to-github)

## Source and binary releases

- Run `npm ci`, `npm run check`, `npm run build:web` and
  `npm run build:temporary-share` in a clean clone before tagging.
- `node scripts/source-archive.mjs` writes `build/source.tar.gz` for manual
  distribution. Review it with `tar -tzf build/source.tar.gz`. Keep the
  corresponding source for the exact version you distribute or offer over
  a network, as required by the [license](../LICENSE).
- To publish installers or an APK, follow [release packaging](RELEASING.md).
  Test installed builds on their target platforms. Distribute corresponding
  source and the required upstream notices and license materials alongside
  the binaries. See [third-party notices](../THIRD_PARTY_NOTICES.md) and
  [model terms](../licenses/README.md).
- Keep signing keys, credentials, logs, personal files and data backups
  outside release uploads. Optional model weights are downloaded separately.

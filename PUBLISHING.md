# Publishing SNMP Explorer to the VS Code Marketplace

> This file is for the maintainer. It is excluded from the VSIX via
> `.vscodeignore`. Nothing here has been executed — publishing is a
> deliberate, manual step.

## 1. Prerequisites

- A Microsoft account and an Azure DevOps organization.
- A Marketplace **publisher**. Create one at
  <https://marketplace.visualstudio.com/manage> — the publisher id is
  permanent and becomes part of the extension id
  (`<publisher>.snmp-explorer`).
- **Update `package.json`:** set `"publisher"` to your real publisher id
  (the repo currently carries the placeholder `wasim-nihal`), and confirm
  `"repository.url"` points at the real repository. The extension
  `name` (`snmp-explorer`) must be unique under that publisher; check
  availability by searching the Marketplace before the first publish.
- Real screenshots in `README.md` (replace the placeholder section) and
  a final read of the README/CHANGELOG.

## 2. Personal Access Token (PAT)

1. Azure DevOps → your organization → **User settings → Personal access
   tokens → New Token**.
2. Scope: **Marketplace → Manage** (custom defined). Organization:
   *All accessible organizations*. Set a short expiry.
3. Store the token in a password manager. Never commit it.

Log in once:

```sh
npx @vscode/vsce login <publisher-id>   # prompts for the PAT
```

## 3. Build the helper for each platform

The extension shells out to `bin/<platform>-<arch>/snmp-helper[.exe]`.
Build the Go helper for every target you intend to ship, e.g.:

```sh
cd helper
GOOS=darwin  GOARCH=arm64 go build -o ../bin/darwin-arm64/snmp-helper .
GOOS=darwin  GOARCH=amd64 go build -o ../bin/darwin-x64/snmp-helper .
GOOS=linux   GOARCH=amd64 go build -o ../bin/linux-x64/snmp-helper .
GOOS=linux   GOARCH=arm64 go build -o ../bin/linux-arm64/snmp-helper .
GOOS=windows GOARCH=amd64 go build -o ../bin/win32-x64/snmp-helper.exe .
```

(Adjust to the helper's own `build.sh` if present. VS Code platform ids
use `x64`/`arm64`, `win32`/`darwin`/`linux`, matching
`process.platform`/`process.arch` in `src/helperClient.ts`.)

### Per-platform VSIX (recommended)

Because the helper is a native binary, publish **platform-specific**
VSIXes so users download only their binary and the right one is
installed:

```sh
npm install
npm run compile
# one per target; each package must contain ONLY that target's bin/ dir
npx @vscode/vsce package --target darwin-arm64
npx @vscode/vsce package --target darwin-x64
npx @vscode/vsce package --target linux-x64
npx @vscode/vsce package --target linux-arm64
npx @vscode/vsce package --target win32-x64
```

Practical approach: stage `bin/` per target in CI (build helper → prune
other platforms' `bin/` folders → `vsce package --target …`), producing
`snmp-explorer-<version>@<target>.vsix` artifacts. A single universal
VSIX containing all binaries also works (the client picks by platform)
but is larger; if you ship universal, do **not** pass `--target`.

Verify each VSIX before publishing:

```sh
npx @vscode/vsce ls --tree            # inspect packaged files
code --install-extension snmp-explorer-<version>@<target>.vsix
```

Then smoke-test in a clean VS Code profile: MIB tree loads, simulator
starts, GET against the simulator returns `sysDescr`, trap listener
starts, and secrets survive a window reload (SecretStorage).

## 4. Publish

```sh
# all platform packages at once:
npx @vscode/vsce publish --packagePath \
  snmp-explorer-<version>@darwin-arm64.vsix \
  snmp-explorer-<version>@darwin-x64.vsix \
  snmp-explorer-<version>@linux-x64.vsix \
  snmp-explorer-<version>@linux-arm64.vsix \
  snmp-explorer-<version>@win32-x64.vsix
```

Or upload the VSIX files manually at
<https://marketplace.visualstudio.com/manage>.

Before the first publish, also consider Open VSX
(<https://open-vsx.org>) for VSCodium/Gitpod users — same VSIX files,
separate account/token (`ovsx publish`).

## 5. Release checklist

- [ ] Bump `version` in `package.json`; move CHANGELOG `[Unreleased]`
      into a dated section.
- [ ] `publisher` and `repository` are real values.
- [ ] Screenshots/GIFs in README are real and current.
- [ ] `npm test` green; `npx tsc -p .` clean.
- [ ] Helper built for every target; each VSIX contains exactly one
      platform's `bin/` and the binary is executable (Unix).
- [ ] Smoke test per §3 in a clean profile, including simulator GET and
      an SNMPv3 authPriv profile if a test agent is available.
- [ ] No secrets, PATs, or local paths in the package
      (`vsce ls --tree` reviewed).
- [ ] Tag the release in git (`v<version>`).

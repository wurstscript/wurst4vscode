# WurstScript for Visual Studio Code

Modern Wurst and Jass development for Warcraft III. Write typed WurstScript, compile to Jass or Lua, and build, test, inspect, and run maps without leaving VS Code.

![WurstScript code with inlay hints and an inline asset preview](https://raw.githubusercontent.com/wurstscript/wurst4vscode/master/images/marketplace/editor_code.webp)

## One extension, complete setup

The extension installs and updates the Wurst compiler, bundled Java runtime, and Grill CLI automatically. No separate Java or compiler setup is needed.

1. Open an existing project folder containing `wurst.build`, or run **Wurst: New Wurst Project**.
2. Accept the installation prompt.
3. Open a `.wurst` file and use the play button to build and run your map.

**Choose WurstScript compiler version** in the Command Palette or the WurstScript status menu lets you install a specific stable release, including an older version. Selecting a specific version pins it across VS Code windows until you choose **Follow latest stable** in the picker. Install/Update honors the pin, and automatic update prompts stay quiet while pinned. The status item shows the installed compiler version. Update prompts follow stable semantic versions; development builds and prereleases are excluded.

Installation and updates are managed under `~/.wurst`. Updates are coordinated across VS Code windows, reuse prepared downloads when retrying, and detect Wurst processes that are locking installation files.

Supported on Windows, macOS, and Linux, with x64 and Arm64 builds where available. NixOS and custom environments can provide Java through `wurst.javaExecutable`.

## Language intelligence

- Context-aware completion with types, parameters, and documentation
- Integrated JassDoc for Warcraft III natives and their Wurst wrappers
- Live diagnostics, inlay hints, signature help, hovers, and quick fixes
- Go to definition, find references, symbol rename, breadcrumbs, and Outline view
- File and workspace symbol search
- Syntax highlighting for Wurst, Jurst/Jass, WTS, FDF, TOC, and MDL
- `@compiletime` gutter markers and workspace-wide quick-fix support
- Clickable asset paths, CodeLens actions, hover previews, and inline icons in source files

WurstScript itself provides packages, classes, closures, extension methods, compile-time code, unit testing, dependency management, and a large WC3-focused standard library. The same source can target Jass or Lua.

## Warcraft III inside VS Code

Opening a supported Warcraft III file selects a dedicated viewer or editor:

| Area | Formats and actions |
| --- | --- |
| Map archives | Browse `.w3x`/`.w3m` MPQ contents, open entries, extract files, or export a folder-mode map |
| Object data | Inspect and edit `.w3u`, `.w3t`, `.w3a`, `.w3b`, `.w3d`, `.w3h`, and `.w3q` |
| Map information | Safely edit supported `.w3i` fields while preserving untouched binary data |
| Map structures | Edit pathing (`.wpm`), minimap icons (`.mmp`), cameras (`.w3c`), and regions (`.w3r`); inspect `.doo`, `.wtg`, and `.wct` files |
| Other map data | Preview `.shd`, `.w3e`, `.w3s`, `.w3l`, `.w3o`, and `.imp` |
| Images and models | Preview `.blp`, `.dds`, `.tga`, `.mdx`, and `.mdl` with 3D animation and team-color controls |
| Audio | Play `.mp3`, `.wav`, `.ogg`, and `.flac` assets |

Packed `.w3x`/`.w3m` maps and Reforged folder-mode maps can both be selected, built, and run. The MPQ viewer can export an existing archive as a version-control-friendly map folder.

![Browse and extract a Warcraft III MPQ map](https://raw.githubusercontent.com/wurstscript/wurst4vscode/master/images/marketplace/editor_mpq.webp)

Object-data editors resolve rawcodes, game metadata, icons, base values, and trigger strings while keeping custom overrides editable.

![Edit Warcraft III unit object data](https://raw.githubusercontent.com/wurstscript/wurst4vscode/master/images/marketplace/editor_objmod.webp)

![Edit Warcraft III map information](https://raw.githubusercontent.com/wurstscript/wurst4vscode/master/images/marketplace/editor_w3i.webp)

The experimental **Wurst: Open Map Terrain & Placement Editor** command renders terrain, cliffs, water, doodads, units, items, and start locations from an exploded map, and lets you select, move, place, and delete units and items. Edits use VS Code undo/redo and save back to `war3mapUnits.doo`.

## Installed-game assets

The extension reads stock Warcraft III data directly from either Reforged CASC storage or legacy MPQ archives. Asset browsers and previews can resolve:

- World Editor names, metadata, rawcodes, and localized `WESTRING` labels
- Unit, item, ability, destructable, doodad, buff, and upgrade icons
- Reforged skin data, models, textures, and terrain art
- Project assets across map folders, imports, the workspace, caches, and game data

This powers searchable object catalogs, inline command-button icons, texture hovers, and models with their dependent textures.

Run **Wurst: Browse Warcraft III Assets** from the Command Palette to inspect models, images and sounds, including without an open file or workspace. Model previews also provide a **Browse assets** toolbar button. Clicking an asset opens its preview and keeps the browser available; the existing code and object-editor pickers still select replacement values.

![Preview an animated Warcraft III model and its textures](https://raw.githubusercontent.com/wurstscript/wurst4vscode/master/images/marketplace/editor_models.webp)

## Build, test, and run

Search for **Wurst** in the Command Palette to:

- Create, install, update, or repair a Wurst project
- Build and run `.w3x`/`.w3m` maps or map folders
- Run all tests, the current file's tests, or the test under the cursor
- Hot run a map and reload its code on every save: Lua maps replace function bodies in the running game, Jass maps use Jass Hot Code Reload
- Configure the Warcraft III executable and launch arguments

On Windows, Run Map uses the signed-in Battle.net app for its Warcraft III 3.x installation. If the app is closed, open it and choose **Retry**, or choose **Use Legacy Launch** for this run. Legacy launch may prompt you to sign in in-game. Set `wurst.wc3LaunchMode` to `legacy` to always launch directly.

Setup restarts Battle.net once to apply the test map arguments. Run **Wurst: Restore Battle.net Launch Settings** from the Command Palette to return the Play button to regular launches.
- Inspect logs or stop stale Wurst language-server processes

## Configuration

Most projects need no custom settings. Common overrides are `wurst.wc3path`, `wurst.gameExePath`, `wurst.wc3RunArgs`, `wurst.mapDocumentPath`, `wurst.javaExecutable`, and the Jass Hot Code Reload settings. Search for **Wurst** in VS Code Settings for the complete list.

For projects edited primarily by agents, enable `wurst.leanEditor` to disable automatic asset thumbnails and asset CodeLens scans. Hover previews and explicit asset commands remain available. Empty files stay untouched by default; **Wurst: Insert Package Header** inserts a header on request, and `wurst.autoPackageHeader` restores automatic insertion when opening an empty document.

Asset CodeLens commands resolve on demand, and asset links defer filesystem lookups until resolution. Large scans yield to edits and cancellation. The language client delays opening hidden documents on the server until they become visible or an edit or request needs them; briefly opened, unedited files can avoid an open/close cycle entirely. Compilers supporting build-status notifications preserve this deferral during startup and automatic restarts too. Older compilers retain the initial-build readiness probe, which synchronizes pending documents.

**Wurst: Prepare AGENTS.md Update** downloads the current WurstSetup template on demand and opens a diff against the project's guide. **Copy Agent Prompt** provides instructions for reconciling changes with local compiler documentation and project-specific rules. Guides created by the extension retain their original template as a comparison baseline; customized guides without a baseline get a conservative reconciliation prompt. Reviewing an update never overwrites `AGENTS.md` or advances the baseline.

**Wurst: Copy Diagnostics** produces a bounded report with repeated-error summaries. Routine inline-preview tracing is available at Debug level in the **Wurst Inline Icons** log channel.

## Learn WurstScript

- [Installation and quick start](https://wurstlang.org/start.html)
- [Beginner guide](https://wurstlang.org/wurstbeginner.html)
- [Language manual](https://wurstlang.org/manual.html)
- [Documentation and tutorials](https://wurstlang.org/documentation)
- [WurstScript on GitHub](https://github.com/wurstscript/WurstScript)
- [Community Discord](https://discord.gg/mSHZpWcadz)

Report extension problems in the [wurst4vscode issue tracker](https://github.com/wurstscript/wurst4vscode/issues).

## Extension development

Use Node.js 22 or a newer LTS release for development and packaging. Clone this repository alongside the `casc-ts` and `war3-model` repositories. These local dependencies must be available at `../casc-ts` and `../war3-model` before running `npm install`. Open the extension folder in VS Code and press `F5` to launch an Extension Development Host.

`npm run package-web` minifies release bundles and locally obfuscates the bundled `war3-model` and `casc-ts` modules. It emits no source maps; VSIX packaging excludes sources, declarations, maps and build tools. Development builds remain readable. Public APIs and model properties retain their names, and hot-path control flow is preserved. This raises the effort needed to inspect distributed code; it does not make client-side code secret. Use `npm run test:e2e:production` to test the actual protected bundles in Chromium.

Before submitting a change, follow the [validation checklist in AGENTS.md](AGENTS.md#validation-checklist). For release packaging, also run `npm run vscode:prepublish`.

For compiler/client startup changes, build the compiler with `gradlew shadowJar` in its `de.peeeq.wurstscript` directory, then run `node scripts/test-lsp-readiness.js <path-to-wurstscript.jar>` here. This opt-in JSON-RPC test covers progress, clients without progress UI, legacy readiness, failed builds, and deferred unsaved buffers. It requires Java 25 on PATH (or `WURST_LSP_TEST_JAVA`).

## Place generated objects in World Editor

Run **wurst: Export object data (.w3o) for World Editor** from the Command Palette and select your input map. It runs compiletime generation and saves the combined map and generated object data to `_build/wurstCreatedObjects.w3o`. Use **Reveal Export**, then import the file through World Editor Object Editor: **Import All Object Data**.

You can save that edited map and use it as the Wurst input map again. Keep generated custom-object rawcodes stable so placements remain valid. Wurst removes and regenerates custom objects marked `wurs = 42`; editor edits to those definitions are replaced. Overrides of existing Blizzard objects are not tagged and become part of the imported base data.

This command requires a compiler with `wurst.exportw3o` support. Older compilers report an unsupported-command error.

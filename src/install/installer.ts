'use strict';

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile, spawnSync } from 'child_process';
import * as vscode from 'vscode';
import { workspace } from 'vscode';
import {
    WURST_HOME, RUNTIME_DIR, COMPILER_DIR, COMPILER_JAR, GRILL_HOME_DIR, UPDATE_SNOOZE_FILE, INSTALLED_VERSION_CACHE_FILE, COMPILER_VERSION_PIN_FILE,
} from '../paths';
import {
    normalizeInstallerPaths, migrateLegacyGrillLayout, installLauncherExecutable,
    isRecoverableInstallError, cleanupOldWurstHome, cleanupWurstSetupJar,
    removeDirSafe, upgradeFolder, ensureDirectoryPath,
    copyDirContents, withRetry, prepareAotCache,
} from './fsUtils';
import { fetchCompilerReleases, fetchLatestCompilerRelease, stableCompilerVersion, compareCompilerVersions, fetchLatestGrillAsset, downloadFileWithProgress, extractZipWithByteProgress } from './downloader';
import type { CompilerRelease } from './downloader';
import { ensureCliOnPath, offerPostInstallActions } from './pathManager';
import { stopLanguageServerIfRunning } from '../languageServer';
import {
    ensureConflictingWurstProcessesStopped,
    InstallCoordinationCancelledError,
    withWurstInstallLock,
} from './installCoordination';
import { appendDiagnostic, formatDiagnosticError, showDiagnosticOutput } from '../features/diagnostics';

type InstallOptions = {
    offerPostInstallActions?: boolean;
    compilerRelease?: CompilerRelease;
    followLatest?: boolean;
};

type PreparedCompilerInstall = {
    tmpWork: string;
    unpack: string;
    grillJar: string;
};

export type UpdateAvailable = {
    installedVersion: string;
    latestVersion: string;
};

// The newer stable release found by the last update check in this window, so the status item, the actions
// menu and the install command can offer it as an update instead of a generic reinstall.
let availableUpdate: UpdateAvailable | undefined;

export function getCompilerVersionPin(): string | undefined {
    try {
        const data = JSON.parse(fs.readFileSync(COMPILER_VERSION_PIN_FILE, 'utf8'));
        return typeof data.version === 'string' ? stableCompilerVersion(data.version) ?? undefined : undefined;
    } catch {
        return undefined;
    }
}

function saveCompilerVersionPin(version: string | undefined): void {
    if (!version) {
        fs.rmSync(COMPILER_VERSION_PIN_FILE, { force: true });
        return;
    }
    fs.mkdirSync(WURST_HOME, { recursive: true });
    fs.writeFileSync(COMPILER_VERSION_PIN_FILE, JSON.stringify({ version }));
}

async function resolveCompilerRelease(selected?: CompilerRelease, followLatest = false): Promise<CompilerRelease> {
    if (selected) return selected;
    if (followLatest) return fetchLatestCompilerRelease();
    const pin = getCompilerVersionPin();
    if (!pin) return fetchLatestCompilerRelease();
    const releases = await fetchCompilerReleases();
    const release = releases.find((item) => item.version === pin);
    if (!release) throw new Error(`Pinned WurstScript compiler ${pin} is unavailable for this platform. Choose another compiler version.`);
    return release;
}

export function getAvailableUpdate(): UpdateAvailable | undefined {
    return availableUpdate;
}

// Snooze state lives in a file under ~/.wurst rather than ExtensionContext.globalState so a "Later"
// choice sticks across separate VS Code profiles/user-data-dirs (e.g. Extension Development Host runs,
// --user-data-dir test profiles) on the same machine, not just the one profile that showed the dialog.
function readUpdateSnoozedUntil(): number {
    try {
        const data = JSON.parse(fs.readFileSync(UPDATE_SNOOZE_FILE, 'utf8'));
        return typeof data.snoozedUntil === 'number' ? data.snoozedUntil : 0;
    } catch {
        return 0;
    }
}

function writeUpdateSnoozedUntil(until: number | undefined): void {
    try {
        if (until == null) {
            fs.rmSync(UPDATE_SNOOZE_FILE, { force: true });
            return;
        }
        fs.mkdirSync(WURST_HOME, { recursive: true });
        fs.writeFileSync(UPDATE_SNOOZE_FILE, JSON.stringify({ snoozedUntil: until }));
    } catch (e) {
        console.warn('Failed to persist update snooze:', e);
    }
}

export function hasNewLayout(): boolean {
    return fs.existsSync(RUNTIME_DIR) && fs.existsSync(COMPILER_DIR);
}

export function isGrillOnPath(): boolean {
    const result = process.platform === 'win32'
        ? spawnSync('where', ['grill'], { stdio: 'ignore' })
        : spawnSync('which', ['grill'], { stdio: 'ignore' });
    return result.status === 0;
}

export function getBundledJava(): string {
    const exe = process.platform === 'win32' ? 'java.exe' : 'java';
    return path.join(RUNTIME_DIR, 'bin', exe);
}

function getCustomJava(): string {
    return workspace.getConfiguration('wurst').get<string>('javaExecutable')?.trim() || '';
}

/** The Java executable the language server runs on: `wurst.javaExecutable`, else the bundled runtime. */
export function getLanguageServerJava(): string {
    return getCustomJava() || getBundledJava();
}

/** Version of a Java executable, from its runtime's `release` file or else `java -version`. */
export async function describeJavaVersion(javaBin: string): Promise<string | null> {
    try {
        const release = await fs.promises.readFile(path.join(path.dirname(path.dirname(javaBin)), 'release'), 'utf8');
        const version = /^JAVA_VERSION="?([^"\r\n]+)"?/m.exec(release)?.[1];
        const vendor = /^IMPLEMENTOR="?([^"\r\n]+)"?/m.exec(release)?.[1];
        if (version) return vendor ? `${version} (${vendor})` : version;
    } catch {
        // No JDK layout around the executable (e.g. `java` from PATH): ask it instead.
    }
    return new Promise((resolve) => {
        execFile(javaBin, ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }, (error, stdout, stderr) => {
            const firstLine = `${stderr || ''}${stdout || ''}`.trim().split(/\r?\n/)[0];
            resolve(error || !firstLine ? null : firstLine);
        });
    });
}

function chmodRuntimeExecutables(): void {
    if (process.platform === 'win32') return;
    const binDir = path.join(RUNTIME_DIR, 'bin');
    try {
        for (const entry of fs.readdirSync(binDir)) {
            const candidate = path.join(binDir, entry);
            try {
                if (fs.lstatSync(candidate).isFile()) fs.chmodSync(candidate, 0o755);
            } catch {}
        }
    } catch {}
    try { fs.chmodSync(path.join(RUNTIME_DIR, 'lib', 'jspawnhelper'), 0o755); } catch {}
}

export async function checkCustomJavaVersion(javaBin: string): Promise<void> {
    if (!fs.existsSync(javaBin)) {
        throw new Error(`Custom Java executable not found: "${javaBin}". Check your wurst.javaExecutable setting.`);
    }
    const output = await new Promise<string>((resolve, reject) => {
        execFile(javaBin, ['-version'], { encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
            const combined = `${stderr || ''}${stdout || ''}`.trim();
            if (error) {
                reject(new Error(`Failed to run custom Java at "${javaBin}": ${error.message || combined}`));
                return;
            }
            resolve(combined);
        });
    });
    const match = output.match(/version "(\d+)/);
    if (!match) throw new Error(`Could not determine Java version from output:\n${output}`);
    const major = parseInt(match[1], 10);
    if (major < 25) {
        throw new Error(
            `WurstScript requires Java 25 or newer, but "${javaBin}" reports version ${major}.\n` +
            `On NixOS, add jdk25 (or newer) to your environment and update wurst.javaExecutable accordingly.`
        );
    }
}

let installedVersionCacheKey = '';
let installedVersionPromise: Promise<string | null> | undefined;

export function getInstalledVersionString(): Promise<string | null> {
    const customJava = getCustomJava();
    const java = getLanguageServerJava();
    if (!customJava && (!fs.existsSync(java) || !fs.existsSync(COMPILER_JAR))) return Promise.resolve(null);
    if (customJava && !fs.existsSync(COMPILER_JAR)) return Promise.resolve(null);

    let jarStamp = '';
    try {
        const stat = fs.statSync(COMPILER_JAR);
        jarStamp = `${stat.size}:${stat.mtimeMs}`;
    } catch {
        return Promise.resolve(null);
    }
    const cacheKey = `${java}|${jarStamp}`;
    if (installedVersionPromise && installedVersionCacheKey === cacheKey) {
        return installedVersionPromise;
    }

    installedVersionCacheKey = cacheKey;
    const persisted = readPersistedInstalledVersion(cacheKey);
    if (persisted) {
        installedVersionPromise = Promise.resolve(persisted);
        return installedVersionPromise;
    }
    installedVersionPromise = new Promise((resolve) => {
        execFile(java, ['-jar', COMPILER_JAR, '-version'], { encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
            if (error) {
                const output = `${stdout || ''}\n${stderr || ''}`.trim();
                const outputDetail = output ? `\n${output}` : '';
                appendDiagnostic(
                    'VS Code extension',
                    `WurstScript version detection failed: ${error.message}${outputDetail}`
                );
                resolve(null);
                return;
            }
            const out = `${stdout || ''}\n${stderr || ''}`.trim();
            const version = out ? (out.split(/\r?\n/).pop() || out) : null;
            if (version) writePersistedInstalledVersion(cacheKey, version);
            resolve(version);
        });
    });
    return installedVersionPromise;
}

// The compiler jar carries no version resource and the language server does not report one, so the
// only source is `java -jar wurstscript.jar -version`. That boots a second JVM right when the
// language server's own JVM is starting, the single most expensive thing this extension did at
// startup. Persist the answer keyed by the jar's identity so it runs once per installed build.
function readPersistedInstalledVersion(cacheKey: string): string | null {
    try {
        const data = JSON.parse(fs.readFileSync(INSTALLED_VERSION_CACHE_FILE, 'utf8'));
        return data && data.cacheKey === cacheKey && typeof data.version === 'string' ? data.version : null;
    } catch {
        return null;
    }
}

function writePersistedInstalledVersion(cacheKey: string, version: string): void {
    try {
        fs.mkdirSync(path.dirname(INSTALLED_VERSION_CACHE_FILE), { recursive: true });
        fs.writeFileSync(INSTALLED_VERSION_CACHE_FILE, JSON.stringify({ cacheKey, version }));
    } catch (e) {
        console.warn('Failed to persist installed WurstScript version:', e);
    }
}

export function extractGitSha(versionString: string): string | null {
    // Compiler versions have used both `-<sha>` and `-g<sha>` suffixes.  Parse
    // the last standalone hash instead of relying on a fixed delimiter width.
    const matches = [...versionString.matchAll(/(?:^|[^0-9a-f])g?([0-9a-f]{7,40})(?=$|[^0-9a-f])/gi)];
    return matches.at(-1)?.[1].toLowerCase() ?? null;
}

export function gitShasMatch(left: string, right: string): boolean {
    const a = left.toLowerCase();
    const b = right.toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(a) || !/^[0-9a-f]{7,40}$/.test(b)) return false;
    return a.startsWith(b) || b.startsWith(a);
}

export function displayGitSha(sha: string): string {
    return sha.slice(0, 7).toLowerCase();
}

export function getBundledGrillExecutable(): string | null {
    const p = path.join(WURST_HOME, process.platform === 'win32' ? 'grill.cmd' : 'grill');
    return fs.existsSync(p) ? p : null;
}

async function repairInstallationLayout() {
    await stopLanguageServerIfRunning();
    normalizeInstallerPaths();
    cleanupWurstSetupJar();
}

export async function ensureInstalledOrOfferMigration(forcePrompt: boolean, options: InstallOptions = {}): Promise<void> {
    migrateLegacyGrillLayout();
    const newLayout = hasNewLayout();
    const hasHomeDir = fs.existsSync(WURST_HOME);

    if (!newLayout) {
        if (!hasHomeDir) {
            if (!forcePrompt) {
                const choice = await vscode.window.showInformationMessage(
                    'Welcome to WurstScript! Would you like to install it now?',
                    { modal: true }, 'Install', 'Not now'
                );
                if (choice !== 'Install') throw new Error('WurstScript is not installed.');
            }
            await installWithRetry(options);
            return;
        }

        const msg = [
            'Old WurstScript installation detected.',
            '',
            'Wurst just got a major update! We now ship a bundled runtime and deliver updates directly via GitHub Releases through this extension.',
            '',
            'Highlights:',
            '• Much faster warm "runmap" (up to ~80%)',
            '• Many bug fixes and improvements',
            '• New language features',
            '',
            'Note:',
            'This release introduces - and future updates may continue to introduce - breaking changes to improve reliability and maintainability.',
            'If you encounter any issues, please let us know on GitHub or Discord.',
        ].join('\n');

        await vscode.window.showInformationMessage(msg, { modal: true }, 'Continue');
        await installWithRetry(options);
        return;
    }

    if (!fs.existsSync(COMPILER_JAR)) {
        await installWithRetry(options);
    }
}

export async function ensureGrillAvailable(options: InstallOptions = {}): Promise<void> {
    if (getBundledGrillExecutable() || isGrillOnPath()) return;
    await installWithRetry(options);
    if (!getBundledGrillExecutable() && !isGrillOnPath()) {
        throw new Error('Grill CLI is not available. Please run "Wurst: Install/Update" and try again.');
    }
}

let activeInstallPromise: Promise<void> | undefined;

export function installWithRetry(options: InstallOptions = {}): Promise<void> {
    if (activeInstallPromise && (options.compilerRelease || options.followLatest)) {
        return activeInstallPromise.then(() => installWithRetry(options));
    }
    if (!activeInstallPromise) {
        activeInstallPromise = runInstallWithRetry(options).finally(() => {
            activeInstallPromise = undefined;
        });
    }
    return activeInstallPromise;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- TODO(lint-cleanup): pre-existing, tracked for a dedicated decomposition pass rather than a rushed refactor here.
async function runInstallWithRetry(options: InstallOptions): Promise<void> {
    let autoRepairAttempted = false;
    let prepared: PreparedCompilerInstall | undefined;
    const initialInstallationStamp = getInstallationStamp();
    try {
        while (true) {
            try {
                await withWurstInstallLock(async (waited) => {
                    if (waited && !options.compilerRelease && !options.followLatest && !getCompilerVersionPin() && getInstallationStamp() !== initialInstallationStamp) {
                        console.log('[wurst] Another VS Code window completed the WurstScript installation; skipping duplicate work.');
                        return;
                    }
                    prepared = await prepareCompilerInstall(prepared, options.compilerRelease, options.followLatest);
                    await installPreparedCompiler(prepared, options);
                    if (options.followLatest) saveCompilerVersionPin(undefined);
                    else if (options.compilerRelease) saveCompilerVersionPin(options.compilerRelease.version);
                });
                return;
            } catch (error) {
                if (error instanceof InstallCoordinationCancelledError) throw error;
                if (!autoRepairAttempted && isRecoverableInstallError(error)) {
                    autoRepairAttempted = true;
                    try { await repairInstallationLayout(); continue; } catch {}
                }
                const message = error instanceof Error ? error.message : String(error);
                appendDiagnostic('VS Code extension', `Installation failed: ${formatDiagnosticError(error)}`);
                const detail = [
                    prepared ? 'Retry and Repair will reuse the already downloaded installer files.' : undefined,
                    isRecoverableInstallError(error)
                        ? 'If a file is locked, close other VS Code windows using WurstScript and any running Wurst/Java processes, then Retry.'
                        : undefined,
                ].filter(Boolean).join('\n\n') || undefined;
                const choice = await vscode.window.showErrorMessage(
                    `Installation failed: ${message}`, { modal: true, detail }, 'Retry', 'Repair', 'View Logs'
                );
                if (choice === 'View Logs') {
                    showDiagnosticOutput();
                    throw error;
                }
                if (choice === 'Repair') { await repairInstallationLayout(); continue; }
                if (choice !== 'Retry') throw error;
            }
        }
    } finally {
        if (prepared) {
            try { await removeDirSafe(prepared.tmpWork); } catch {}
        }
    }
}

function getInstallationStamp(): string {
    try {
        const jar = fs.statSync(COMPILER_JAR);
        const compilerDir = fs.statSync(COMPILER_DIR);
        return `${jar.size}:${jar.mtimeMs}:${compilerDir.ctimeMs}`;
    } catch {
        return 'missing';
    }
}

async function prepareCompilerInstall(existing?: PreparedCompilerInstall, selected?: CompilerRelease, followLatest = false): Promise<PreparedCompilerInstall> {
    if (existing && fs.existsSync(existing.unpack) && fs.existsSync(existing.grillJar)) {
        return existing;
    }

    let tmpWork: string | undefined;
    try {
        return await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Preparing WurstScript installer', cancellable: false },
            async (progress) => {
                progress.report({ message: 'Fetching release info...', increment: 5 });
                const asset = await resolveCompilerRelease(selected, followLatest);

                tmpWork = path.join(os.tmpdir(), `wurst-install-${Date.now()}-${process.pid}`);
                const tmpZip = path.join(tmpWork, 'payload.zip');
                const unpack = path.join(tmpWork, 'unpacked');
                const grillJar = path.join(tmpWork, 'grill.jar');
                fs.mkdirSync(unpack, { recursive: true });

                let last = 0;
                const DL_WEIGHT = 70, EX_WEIGHT = 18, GRILL_WEIGHT = 10;

                await downloadFileWithProgress(asset.url, tmpZip, (pct) => {
                    const scaled = (pct / 100) * DL_WEIGHT;
                    const inc = Math.max(0, scaled - last); last += inc;
                    progress.report({ message: `Downloading compiler ${asset.version}... ${Math.floor(pct)}%`, increment: inc });
                });

                await extractZipWithByteProgress(tmpZip, unpack, (pct) => {
                    const scaled = DL_WEIGHT + (pct / 100) * EX_WEIGHT;
                    const inc = Math.max(0, scaled - last); last += inc;
                    progress.report({ message: `Extracting compiler... ${Math.floor(pct)}%`, increment: inc });
                });
                try { fs.unlinkSync(tmpZip); } catch {}

                const srcRuntime = path.join(unpack, 'wurst-runtime');
                const srcCompiler = path.join(unpack, 'wurst-compiler');
                if (!fs.existsSync(srcRuntime) || !fs.existsSync(path.join(srcCompiler, 'wurstscript.jar'))) {
                    throw new Error('Installation incomplete: runtime or compiler not found after extraction.');
                }

                const grillAsset = await fetchLatestGrillAsset();
                await downloadFileWithProgress(grillAsset.url, grillJar, (pct) => {
                    const scaled = DL_WEIGHT + EX_WEIGHT + (pct / 100) * GRILL_WEIGHT;
                    const inc = Math.max(0, scaled - last); last += inc;
                    progress.report({ message: `Downloading Grill CLI... ${Math.floor(pct)}%`, increment: inc });
                });

                progress.report({ message: 'Installer ready', increment: Math.max(0, 100 - last) });
                return { tmpWork, unpack, grillJar };
            }
        );
    } catch (error) {
        if (tmpWork) {
            try { await removeDirSafe(tmpWork); } catch {}
        }
        throw error;
    }
}

async function installPreparedCompiler(prepared: PreparedCompilerInstall, options: InstallOptions): Promise<void> {
    // Activation can be awaiting this installation before it has created a client. Preserve
    // that startup; only stop a client which actually owns the compiler being replaced.
    const stoppedLocalServer = await stopLanguageServerIfRunning(false);
    try {
        await ensureConflictingWurstProcessesStopped();
    } catch (error) {
        if (stoppedLocalServer && error instanceof InstallCoordinationCancelledError) {
            await vscode.commands.executeCommand('workbench.action.reloadWindow');
        }
        throw error;
    }

    await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Installing WurstScript', cancellable: false },
        async (progress) => {
            progress.report({ message: 'Preparing local install files...', increment: 5 });
            const attemptWork = path.join(prepared.tmpWork, `attempt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
            const attemptUnpack = path.join(attemptWork, 'unpacked');

            try {
                copyDirContents(prepared.unpack, attemptUnpack);

                const srcRuntime = path.join(attemptUnpack, 'wurst-runtime');
                const srcCompiler = path.join(attemptUnpack, 'wurst-compiler');
                const srcLauncher = path.join(attemptUnpack, process.platform === 'win32' ? 'wurstscript.cmd' : 'wurstscript');
                const srcGrill = path.join(attemptUnpack, process.platform === 'win32' ? 'grill.cmd' : 'grill');

                progress.report({ message: 'Installing bundled runtime...', increment: 25 });
                fs.mkdirSync(WURST_HOME, { recursive: true });
                await upgradeFolder(srcRuntime, RUNTIME_DIR);

                progress.report({ message: 'Installing compiler...', increment: 35 });
                await upgradeFolder(srcCompiler, COMPILER_DIR);
                prepareAotCache(COMPILER_JAR);
                installLauncherExecutable(srcLauncher);
                installLauncherExecutable(srcGrill);
                chmodRuntimeExecutables();

                progress.report({ message: 'Installing Grill CLI...', increment: 20 });
                ensureDirectoryPath(GRILL_HOME_DIR);
                const grillDest = path.join(GRILL_HOME_DIR, 'grill.jar');
                await withRetry(() => fs.copyFileSync(prepared.grillJar, grillDest));
                console.log('[wurst] Installed Grill CLI at', grillDest);

                cleanupOldWurstHome();
                cleanupWurstSetupJar();
            } finally {
                try { await removeDirSafe(attemptWork); } catch {}
            }

            progress.report({ message: 'Finishing up installation...', increment: 15 });

            const pathUpdate = await ensureCliOnPath();
            if (options.offerPostInstallActions !== false) {
                await offerPostInstallActions(pathUpdate);
            }
        }
    );
}

export async function chooseCompilerVersion(): Promise<(CompilerRelease & { followLatest?: boolean }) | undefined> {
    const pin = getCompilerVersionPin();
    const [releases, installed] = await Promise.all([fetchCompilerReleases(), getInstalledVersionString()]);
    if (!releases.length) throw new Error('No stable WurstScript compiler releases are available for this platform.');
    const current = installed ? stableCompilerVersion(installed) : null;
    const items = releases.map((release, index) => {
        const description = [
            release.version === current ? 'Installed' : undefined,
            release.version === pin ? 'Pinned' : undefined,
            index === 0 ? 'Latest' : undefined,
            current && compareCompilerVersions(release.version, current) < 0 ? 'Downgrade' : undefined,
        ].filter(Boolean).join(' · ');
        return { label: release.version, description, release };
    });
    const selected = await vscode.window.showQuickPick([
        { label: 'Follow latest stable', description: pin ? 'Unpin and receive stable updates' : 'Receive stable updates', release: { ...releases[0], followLatest: true } },
        ...items,
    ], {
        title: 'Wurst: Choose compiler version',
        placeHolder: `Installed: ${installed ?? 'none'}. Choose a stable release; VS Code reloads after installation.`,
    });
    return selected?.release;
}

export async function maybeOfferUpdate(onUpdateAvailable?: (update: UpdateAvailable) => void): Promise<void> {
    try {
        if (!hasNewLayout() || !fs.existsSync(COMPILER_JAR) || getCompilerVersionPin()) return;
        const installed = await getInstalledVersionString();
        if (!installed) {
            appendDiagnostic('VS Code extension', 'Update check skipped: installed WurstScript version could not be determined.');
            return;
        }
        const current = stableCompilerVersion(installed);
        const latest = await fetchLatestCompilerRelease();
        if (current && compareCompilerVersions(current, latest.version) >= 0) {
            availableUpdate = undefined;
            return;
        }
        availableUpdate = { installedVersion: current ?? installed, latestVersion: latest.version };
        onUpdateAvailable?.(availableUpdate);
        if (readUpdateSnoozedUntil() > Date.now()) return;
        const message = current
            ? `A newer WurstScript version is available. Installed: ${current} · Latest: ${latest.version}`
            : `WurstScript now uses stable releases. Move from ${installed} to version ${latest.version}?`;
        const choice = await vscode.window.showInformationMessage(message, 'Update', 'Later');
        if (choice === 'Update') {
            writeUpdateSnoozedUntil(undefined);
            await vscode.commands.executeCommand('wurst.installOrUpdate');
        } else if (choice === 'Later') {
            writeUpdateSnoozedUntil(nextLocalDayStartMs());
        }
    } catch (e) {
        appendDiagnostic('VS Code extension', `Update check failed: ${formatDiagnosticError(e)}`);
    }
}

function nextLocalDayStartMs(): number {
    const next = new Date();
    next.setHours(24, 0, 0, 0);
    return next.getTime();
}

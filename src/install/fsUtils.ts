'use strict';

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    WURST_HOME, RUNTIME_DIR, COMPILER_DIR, GRILL_HOME_DIR, LEGACY_GRILL_DIR,
} from '../paths';

interface AotMetadata {
    jarTimeMs: number;
    jarSize: number;
    jarSha256: string;
    cacheSize: number;
}

function packagedCache(jar: string) {
    const cache = path.join(path.dirname(jar), 'wurstscript.aot');
    if (!fs.existsSync(cache + '.json') || !fs.existsSync(cache)) return;
    const metadata: AotMetadata = JSON.parse(fs.readFileSync(cache + '.json', 'utf8'));
    if (!Number.isSafeInteger(metadata.jarTimeMs) || metadata.jarSize !== fs.statSync(jar).size
        || metadata.cacheSize !== fs.statSync(cache).size || metadata.cacheSize <= 0) return;
    return { cache, metadata };
}

/** Java checks the training jar's modification time. ZIP extraction and installation both change it. */
export function prepareAotCache(jar: string) {
    try {
        const bundle = packagedCache(jar);
        if (!bundle) return;
        const hash = crypto.createHash('sha256').update(fs.readFileSync(jar)).digest('hex');
        if (hash !== bundle.metadata.jarSha256) {
            console.warn('Skipping the AOT cache because the compiler jar does not match the training jar.');
            return;
        }
        fs.utimesSync(jar, fs.statSync(jar).atime, new Date(bundle.metadata.jarTimeMs));
    } catch (error) {
        console.warn('Could not prepare the WurstScript AOT cache:', error);
    }
}

function trainedCache(javaExecutable: string, jar: string): string | undefined {
    const runtime = path.resolve(path.dirname(jar), '..', 'wurst-runtime');
    if (path.dirname(path.dirname(path.resolve(javaExecutable))) !== runtime) return;
    try {
        const bundle = packagedCache(jar);
        if (!bundle || fs.statSync(jar).mtimeMs !== bundle.metadata.jarTimeMs) return;
        const release = fs.readFileSync(path.join(runtime, 'release'), 'utf8');
        if (/^JAVA_VERSION="27[."+-]/m.test(release)) return bundle.cache;
    } catch (error) {
        console.warn('Could not read the WurstScript AOT cache metadata:', error);
    }
}

/**
 * Prefer the AOT cache trained for the bundled runtime. For older packages and custom JVMs,
 * let the JVM create an AppCDS archive next to the compiler jar when the first session ends.
 *
 * The archive is named after what it was recorded for (runtime, jar path, size and modification time). The JVM
 * only ignores an archive which does not fit, it does not write a new one, so an update would leave the server
 * without; the archives of other jars and runtimes are removed here instead. No options when the folder cannot
 * be written, because the JVM then aborts when the session ends. `-Xlog:disable` because the JVM reports archive
 * trouble on stdout, which is the protocol stream.
 *
 * Needs the runtime's own base archive, which the distribution builds (jlink --generate-cds-archive); without it
 * the JVM runs as before.
 */
export function appCdsJvmOptions(javaExecutable: string, compilerJar: string, javaOpts: string[] = []): string[] {
    // CDS dumping rejects native JVMTI agents (including JDWP). Agent sessions run without archive creation.
    if (javaOpts.some((option) => ['-agentlib:', '-agentpath:', '-javaagent:', '-Xrun'].some((prefix) => option.startsWith(prefix)))) return [];
    try {
        const dir = path.dirname(compilerJar);
        const trained = trainedCache(javaExecutable, compilerJar);
        if (trained) return ['-XX:AOTCache=' + trained, '-Xlog:disable'];
        // access(W_OK) says yes to any folder on Windows
        const probe = path.join(dir, `.write-probe-${process.pid}`);
        fs.writeFileSync(probe, '');
        fs.unlinkSync(probe);

        let release = '';
        try {
            release = fs.readFileSync(path.join(path.dirname(path.dirname(javaExecutable)), 'release'), 'utf8');
        } catch {
            // a java without a release file (from PATH) is told apart by its path
        }
        const jar = fs.statSync(compilerJar);
        const key = crypto.createHash('sha1')
            .update([javaExecutable, release, compilerJar, jar.size, Math.floor(jar.mtimeMs)].join('|'))
            .digest('hex').slice(0, 12);
        const archive = path.join(dir, `wurstscript-${key}.jsa`);
        for (const entry of fs.readdirSync(dir)) {
            if (/^wurstscript-[0-9a-f]{12}\.jsa$/.test(entry) && entry !== path.basename(archive)) {
                try { fs.unlinkSync(path.join(dir, entry)); } catch { /* in use by a session of the old version */ }
            }
        }
        return ['-XX:+AutoCreateSharedArchive', `-XX:SharedArchiveFile=${archive}`, '-Xlog:disable'];
    } catch {
        return [];
    }
}

export function sleep(ms: number) {
    return new Promise((res) => setTimeout(res, ms));
}

export async function withRetry<T>(fn: () => T | Promise<T>, attempts = 8, delayMs = 200): Promise<T> {
    let lastErr: any;
    for (let i = 0; i < attempts; i++) {
        try {
            return await fn();
        } catch (e: any) {
            lastErr = e;
            if (e?.code !== 'EBUSY' && e?.code !== 'EPERM' && e?.code !== 'EACCES') throw e;
            await sleep(delayMs * Math.pow(1.4, i));
        }
    }
    throw lastErr;
}

export function copyDirContents(srcDir: string, destDir: string) {
    fs.mkdirSync(destDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir)) {
        const s = path.join(srcDir, entry);
        const d = path.join(destDir, entry);
        const st = fs.statSync(s);
        if (st.isDirectory()) {
            copyDirContents(s, d);
        } else if (st.isFile()) {
            fs.copyFileSync(s, d);
        }
    }
}

export async function copyDirContentsWithRetry(srcDir: string, destDir: string) {
    fs.mkdirSync(destDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir)) {
        const s = path.join(srcDir, entry);
        const d = path.join(destDir, entry);
        const st = fs.statSync(s);
        if (st.isDirectory()) {
            await copyDirContentsWithRetry(s, d);
        } else if (st.isFile()) {
            await withRetry(() => fs.copyFileSync(s, d));
        }
    }
}

export async function upgradeFolder(src: string, dest: string) {
    try {
        if (fs.existsSync(dest)) await removeDirSafe(dest);
        await withRetry(() => fs.renameSync(src, dest));
        return;
    } catch {
        await copyDirContentsWithRetry(src, dest);
        try { await removeDirSafe(src); } catch {}
    }
}

export async function removeDirSafe(dir: string) {
    if (!fs.existsSync(dir)) return;
    await withRetry(() => fs.rmSync(dir, { recursive: true, force: true }));
}

export function forceDeletePath(p: string): boolean {
    try {
        fs.rmSync(p, { recursive: true, force: true });
        return !fs.existsSync(p);
    } catch {}
    try { fs.chmodSync(p, 0o666); } catch {}
    try {
        fs.unlinkSync(p);
        return !fs.existsSync(p);
    } catch {}
    return false;
}

export function isDirectoryPath(p: string): boolean {
    try { return fs.lstatSync(p).isDirectory(); } catch { return false; }
}

export function ensureDirectoryPath(dir: string) {
    if (fs.existsSync(dir)) {
        if (fs.lstatSync(dir).isDirectory()) return;
        if (!forceDeletePath(dir)) throw new Error(`Path exists but is not a directory: ${dir}`);
    }
    fs.mkdirSync(dir, { recursive: true });
}

export function ensureDirOrDeleteConflictingPath(p: string) {
    if (!fs.existsSync(p)) { fs.mkdirSync(p, { recursive: true }); return; }
    if (isDirectoryPath(p)) return;
    if (!forceDeletePath(p)) throw new Error(`Conflicting non-directory path cannot be removed: ${p}`);
    fs.mkdirSync(p, { recursive: true });
}

export function migrateLegacyGrillLayout() {
    if (!fs.existsSync(WURST_HOME) || !fs.existsSync(LEGACY_GRILL_DIR)) return;
    let st: fs.Stats;
    try { st = fs.lstatSync(LEGACY_GRILL_DIR); } catch { return; }
    if (!st.isDirectory()) return;

    ensureDirectoryPath(GRILL_HOME_DIR);
    try {
        for (const entry of fs.readdirSync(LEGACY_GRILL_DIR)) {
            if (!entry.toLowerCase().endsWith('.jar')) continue;
            const src = path.join(LEGACY_GRILL_DIR, entry);
            const dst = path.join(GRILL_HOME_DIR, entry);
            if (fs.existsSync(dst)) { forceDeletePath(src); continue; }
            try { fs.renameSync(src, dst); } catch {
                try { fs.copyFileSync(src, dst); forceDeletePath(src); } catch {}
            }
        }
    } catch {}
    forceDeletePath(LEGACY_GRILL_DIR);
}

export function installLauncherExecutable(srcExecutable: string) {
    if (!fs.existsSync(srcExecutable)) return;
    const target = path.join(WURST_HOME, path.basename(srcExecutable));
    try {
        if (fs.existsSync(target) && !forceDeletePath(target)) throw new Error(`Failed to replace: ${target}`);
        fs.renameSync(srcExecutable, target);
        if (process.platform !== 'win32') {
            try { fs.chmodSync(target, 0o755); } catch {}
        }
    } catch { /* ignore */ }
}

export function normalizeInstallerPaths() {
    ensureDirOrDeleteConflictingPath(WURST_HOME);
    ensureDirOrDeleteConflictingPath(RUNTIME_DIR);
    ensureDirOrDeleteConflictingPath(COMPILER_DIR);
    ensureDirOrDeleteConflictingPath(GRILL_HOME_DIR);
    migrateLegacyGrillLayout();
}

export function isRecoverableInstallError(error: unknown): boolean {
    const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
    return ['eexist', 'enotdir', 'enotempty', 'eperm', 'ebusy', 'path exists but is not a directory']
        .some((m) => msg.includes(m));
}

export function cleanupOldWurstHome() {
    const allowed = new Set(['logs', 'grill', 'grill-cli', 'grill.cmd', 'wurstscript', 'wurstscript.cmd', 'wurst-runtime', 'wurst-compiler', 'compiler-version.json']);
    if (!fs.existsSync(WURST_HOME)) return;
    for (const entry of fs.readdirSync(WURST_HOME)) {
        if (!allowed.has(entry)) forceDeletePath(path.join(WURST_HOME, entry));
    }
}

export function cleanupWurstSetupJar() {
    if (!fs.existsSync(WURST_HOME)) return;
    const jarPattern = /^wurstsetup.*\.jar$/i;
    for (const dir of [WURST_HOME, GRILL_HOME_DIR, LEGACY_GRILL_DIR]) {
        if (!fs.existsSync(dir)) continue;
        try { if (!fs.lstatSync(dir).isDirectory()) continue; } catch { continue; }
        for (const entry of fs.readdirSync(dir)) {
            if (jarPattern.test(entry)) forceDeletePath(path.join(dir, entry));
        }
    }
}

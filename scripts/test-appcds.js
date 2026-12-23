'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTsLoader } = require('../e2e/harness/tsLoader');

const { appCdsJvmOptions, prepareAotCache } = createTsLoader()('src/install/fsUtils.ts');

function install(root, release = 'JAVA_VERSION="25.0.1"\n') {
    const runtime = path.join(root, 'wurst-runtime');
    const compiler = path.join(root, 'wurst-compiler');
    fs.mkdirSync(path.join(runtime, 'bin'), { recursive: true });
    fs.mkdirSync(compiler, { recursive: true });
    fs.writeFileSync(path.join(runtime, 'release'), release);
    const java = path.join(runtime, 'bin', 'java.exe');
    const jar = path.join(compiler, 'wurstscript.jar');
    fs.writeFileSync(java, '');
    fs.writeFileSync(jar, 'compiler 1');
    return { java, jar, compiler };
}

function archiveOf(options) {
    const flag = options.find((option) => option.startsWith('-XX:SharedArchiveFile='));
    assert.ok(flag, `no archive in ${JSON.stringify(options)}`);
    return flag.slice('-XX:SharedArchiveFile='.length);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wurst-appcds-'));
try {
    const { java, jar, compiler } = install(tmp);

    // the options: a JDK managed archive next to the jar, and no JVM log lines on the protocol stream
    for (const agent of ['-agentlib:jdwp=transport=dt_socket', '-agentpath:C:/agents/profiler.dll', '-javaagent:profiler.jar', '-Xrunjdwp:transport=dt_socket']) {
        assert.deepStrictEqual(appCdsJvmOptions(java, jar, [agent]), [], 'agent sessions must not request CDS dumping');
    }

    const options = appCdsJvmOptions(java, jar);
    assert.deepStrictEqual(options.filter((option) => !option.startsWith('-XX:SharedArchiveFile=')),
        ['-XX:+AutoCreateSharedArchive', '-Xlog:disable']);
    const archive = archiveOf(options);
    assert.strictEqual(path.dirname(archive), compiler);
    assert.match(path.basename(archive), /^wurstscript-[0-9a-f]{12}\.jsa$/);
    assert.deepStrictEqual(appCdsJvmOptions(java, jar), options, 'the same install gets the same archive');
    assert.deepStrictEqual(fs.readdirSync(compiler), ['wurstscript.jar'], 'the write probe is removed');

    // an update: the archive of the old jar does not fit and is not replaced by the JVM, so it is removed here
    fs.writeFileSync(archive, 'archive of compiler 1');
    fs.writeFileSync(path.join(compiler, 'notes.jsa'), 'not ours');
    fs.writeFileSync(path.join(compiler, 'wurstscript-latest.jsa'), 'not ours');
    fs.writeFileSync(jar, 'compiler 2 is longer');
    const updated = archiveOf(appCdsJvmOptions(java, jar));
    assert.notStrictEqual(updated, archive);
    assert.ok(!fs.existsSync(archive), 'the archive of the old jar is removed');
    assert.deepStrictEqual(fs.readdirSync(compiler).sort(), ['notes.jsa', 'wurstscript-latest.jsa', 'wurstscript.jar']);

    // a jar with the same size, rewritten later, is another jar
    const stat = fs.statSync(jar);
    fs.utimesSync(jar, stat.atime, new Date(stat.mtimeMs + 5000));
    assert.notStrictEqual(archiveOf(appCdsJvmOptions(java, jar)), updated);

    // another runtime, at the same path or elsewhere, is another archive
    const other = install(path.join(tmp, 'other'), 'JAVA_VERSION="25.0.3"\n');
    fs.copyFileSync(jar, other.jar);
    fs.utimesSync(other.jar, fs.statSync(jar).atime, fs.statSync(jar).mtime);
    assert.notStrictEqual(archiveOf(appCdsJvmOptions(other.java, other.jar)).split(path.sep).pop(),
        archiveOf(appCdsJvmOptions(java, jar)).split(path.sep).pop());

    // a folder which cannot be written gets no options (the JVM aborts at exit when it cannot write the archive)
    assert.deepStrictEqual(appCdsJvmOptions(java, path.join(tmp, 'missing', 'wurstscript.jar')), []);
    // and so does a jar which is not there
    fs.unlinkSync(jar);
    assert.deepStrictEqual(appCdsJvmOptions(java, jar), []);
    assert.ok(!fs.readdirSync(compiler).some((entry) => entry.startsWith('.write-probe')));
    const bundled = install(path.join(tmp, 'AOT install'), 'JAVA_VERSION="27"');
    const cache = path.join(bundled.compiler, 'wurstscript.aot');
    const metadata = { jarTimeMs: 1800000000000, jarSize: 10, cacheSize: 5,
        jarSha256: require('crypto').createHash('sha256').update('compiler 1').digest('hex') };
    fs.writeFileSync(cache, 'cache');
    fs.writeFileSync(cache + '.json', JSON.stringify(metadata));
    prepareAotCache(bundled.jar);
    assert.equal(fs.statSync(bundled.jar).mtimeMs, metadata.jarTimeMs);
    assert.deepStrictEqual(appCdsJvmOptions(bundled.java, bundled.jar), ['-XX:AOTCache=' + cache, '-Xlog:disable']);
    assert.deepStrictEqual(appCdsJvmOptions(bundled.java, bundled.jar, ['-javaagent:debug.jar']), []);
    archiveOf(appCdsJvmOptions(other.java, bundled.jar));
    const release = path.join(path.dirname(path.dirname(bundled.java)), 'release');
    fs.writeFileSync(release, 'JAVA_VERSION="21"');
    archiveOf(appCdsJvmOptions(bundled.java, bundled.jar));
    fs.writeFileSync(release, 'JAVA_VERSION="27.0.1"');
    assert.ok(appCdsJvmOptions(bundled.java, bundled.jar)[0].startsWith('-XX:AOTCache='));
    fs.utimesSync(bundled.jar, new Date(), new Date(metadata.jarTimeMs + 5000));
    archiveOf(appCdsJvmOptions(bundled.java, bundled.jar));
    prepareAotCache(bundled.jar);
    fs.writeFileSync(cache, 'bad');
    archiveOf(appCdsJvmOptions(bundled.java, bundled.jar));
    fs.writeFileSync(cache, 'cache');
    fs.writeFileSync(bundled.jar, 'compiler 2');
    prepareAotCache(bundled.jar);
    assert.notEqual(fs.statSync(bundled.jar).mtimeMs, metadata.jarTimeMs);
    archiveOf(appCdsJvmOptions(bundled.java, bundled.jar));
    console.log('appcds options ok');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

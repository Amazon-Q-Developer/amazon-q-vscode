/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as sinon from 'sinon'
import * as vscode from 'vscode'
import fs from 'fs' // eslint-disable-line no-restricted-imports
import os from 'os'
import path from 'path'
import {
    amazonQDiffScheme,
    diffUtilities,
    ensureTempDirPath,
    makeTemporaryToolkitFolder,
    tempDirPath,
} from 'aws-core-vscode/shared'
import { FeatureUseCase, ZipUtil } from 'aws-core-vscode/codewhisperer'
import { closeAllEditors, TestFolder } from 'aws-core-vscode/test'

type Stubs = { tmpdir: string; euid?: number; platform?: NodeJS.Platform; mkdirFails?: boolean; fstatFails?: boolean }

/**
 * Runs `fn` with `os.tmpdir()` (and optionally the user id, the platform or one fs call) replaced, and restores
 * them before returning. `fn` must be synchronous so no other code runs while the stubs are in place.
 */
function withStubs<T>(stubs: Stubs, fn: () => T): T {
    const sandbox = sinon.createSandbox()
    try {
        sandbox.stub(os, 'tmpdir').returns(stubs.tmpdir)
        if (stubs.euid !== undefined) {
            sandbox.stub(process, 'geteuid').returns(stubs.euid)
        }
        if (stubs.platform !== undefined) {
            sandbox.stub(process, 'platform').value(stubs.platform)
        }
        if (stubs.mkdirFails) {
            sandbox.stub(fs, 'mkdirSync').throws(Object.assign(new Error('mkdir failed'), { code: 'EACCES' }))
        }
        if (stubs.fstatFails) {
            sandbox.stub(fs, 'fstatSync').throws(Object.assign(new Error('fstat failed'), { code: 'EIO' }))
        }
        return fn()
    } finally {
        sandbox.restore()
    }
}

function modeOf(p: string): number {
    return fs.statSync(p).mode & 0o777
}

describe('ensureTempDirPath', function () {
    let testFolder: TestFolder
    let base: string
    let uid: number
    let name: string

    beforeEach(async function () {
        if (process.platform === 'win32') {
            this.skip()
        }
        // Created before any stub, since TestFolder itself uses the temporary folder.
        testFolder = await TestFolder.create()
        base = testFolder.path
        uid = process.geteuid!()
        name = `aws-toolkit-vscode-${uid}`
    })

    afterEach(function () {
        // Point the module state back at the real folder for later tests.
        ensureTempDirPath()
    })

    function assertNewFolder(dir: string, existing: string) {
        assert.notStrictEqual(dir, existing)
        assert.ok(dir.startsWith(existing + '-'), `expected ${dir} to start with ${existing}-`)
        assert.strictEqual(modeOf(dir), 0o700)
        assert.strictEqual(fs.lstatSync(dir).isDirectory(), true)
    }

    it('uses a folder named for the current user under the system temp folder', function () {
        const dir = ensureTempDirPath()
        assert.strictEqual(dir, path.join(os.tmpdir(), name))
        assert.strictEqual(tempDirPath, dir)
    })

    it('creates the folder with owner-only access', function () {
        const sandbox = sinon.createSandbox()
        let dir!: string
        let mkdir!: sinon.SinonSpy
        try {
            sandbox.stub(os, 'tmpdir').returns(base)
            mkdir = sandbox.spy(fs, 'mkdirSync')
            dir = ensureTempDirPath()
        } finally {
            sandbox.restore()
        }
        assert.strictEqual(dir, path.join(base, name))
        assert.strictEqual(modeOf(dir), 0o700)
        assert.strictEqual(mkdir.callCount, 1)
        assert.deepStrictEqual(mkdir.firstCall.args, [dir, { recursive: true, mode: 0o700 }])
    })

    it('limits an existing folder to owner-only access', function () {
        const existing = path.join(base, name)
        fs.mkdirSync(existing)
        fs.chmodSync(existing, 0o755)
        const dir = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assert.strictEqual(dir, existing)
        assert.strictEqual(modeOf(dir), 0o700)
    })

    it('uses a new folder when the name is a symbolic link', function () {
        const existing = path.join(base, name)
        const target = path.join(base, 'target')
        fs.mkdirSync(target)
        fs.symlinkSync(target, existing)
        const dir = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assertNewFolder(dir, existing)
        assert.deepStrictEqual(fs.readdirSync(target), [])
    })

    it('uses a new folder when the name is a symbolic link to a missing path', function () {
        const existing = path.join(base, name)
        const target = path.join(base, 'missing')
        fs.symlinkSync(target, existing)
        const dir = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assertNewFolder(dir, existing)
        assert.strictEqual(fs.existsSync(target), false)
    })

    it('uses a new folder when the name is a file', function () {
        const existing = path.join(base, name)
        fs.writeFileSync(existing, '')
        const dir = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assertNewFolder(dir, existing)
    })

    it('uses a new folder when group or others can write the folder', function () {
        const existing = path.join(base, name)
        fs.mkdirSync(existing)
        fs.chmodSync(existing, 0o777)
        const dir = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assertNewFolder(dir, existing)
        assert.strictEqual(modeOf(existing), 0o777)
    })

    it('uses a new folder when the group can write the folder', function () {
        const existing = path.join(base, name)
        fs.mkdirSync(existing)
        fs.chmodSync(existing, 0o770)
        const dir = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assertNewFolder(dir, existing)
        assert.strictEqual(modeOf(existing), 0o770)
    })

    it('removes group read access from an existing folder', function () {
        const existing = path.join(base, name)
        fs.mkdirSync(existing)
        fs.chmodSync(existing, 0o750)
        const dir = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assert.strictEqual(dir, existing)
        assert.strictEqual(modeOf(dir), 0o700)
    })

    it('uses a new folder when the folder has a different owner', function () {
        // The folder is owned by the real user; the stub makes the code expect uid + 1.
        const existing = path.join(base, `aws-toolkit-vscode-${uid + 1}`)
        fs.mkdirSync(existing, { mode: 0o700 })
        const dir = withStubs({ tmpdir: base, euid: uid + 1 }, () => ensureTempDirPath())
        assertNewFolder(dir, existing)
    })

    it('uses a new folder when the folder cannot be created', function () {
        const dir = withStubs({ tmpdir: base, mkdirFails: true }, () => ensureTempDirPath())
        assertNewFolder(dir, path.join(base, name))
    })

    it('uses a new folder when the folder cannot be checked', function () {
        fs.mkdirSync(path.join(base, name), { mode: 0o700 })
        const dir = withStubs({ tmpdir: base, fstatFails: true }, () => ensureTempDirPath())
        assertNewFolder(dir, path.join(base, name))
    })

    it('keeps the same new folder while it is unchanged and makes another after it changes', function () {
        fs.writeFileSync(path.join(base, name), '')
        const first = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        const second = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assert.strictEqual(second, first)
        fs.chmodSync(first, 0o777)
        const third = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assert.notStrictEqual(third, first)
        assertNewFolder(third, path.join(base, name))
    })

    it('uses the folder an earlier session made instead of making another', function () {
        fs.writeFileSync(path.join(base, name), '')
        const earlier = fs.mkdtempSync(path.join(base, `${name}-`))
        const dir = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assert.strictEqual(dir, earlier)
        assert.strictEqual(modeOf(dir), 0o700)
        assert.deepStrictEqual(fs.readdirSync(base).sort(), [name, path.basename(earlier)].sort())
    })

    it('makes another folder when the folders an earlier session left do not pass the checks', function () {
        fs.writeFileSync(path.join(base, name), '')
        const groupWritable = path.join(base, `${name}-aaaaaa`)
        fs.mkdirSync(groupWritable)
        fs.chmodSync(groupWritable, 0o770)
        const target = path.join(base, 'target')
        fs.mkdirSync(target, { mode: 0o700 })
        fs.symlinkSync(target, path.join(base, `${name}-bbbbbb`))
        fs.writeFileSync(path.join(base, `${name}-cccccc`), '')
        const dir = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assertNewFolder(dir, path.join(base, name))
        assert.ok(![groupWritable, target].includes(dir))
        assert.ok(!['aaaaaa', 'bbbbbb', 'cccccc'].some((s) => dir.endsWith(s)))
        assert.strictEqual(modeOf(groupWritable), 0o770)
    })

    it('makes another folder when the earlier folder has a different owner', function () {
        // The folder is owned by the real user; the stub makes the code expect uid + 1.
        const other = `aws-toolkit-vscode-${uid + 1}`
        fs.writeFileSync(path.join(base, other), '')
        const earlier = fs.mkdtempSync(path.join(base, `${other}-`))
        const dir = withStubs({ tmpdir: base, euid: uid + 1 }, () => ensureTempDirPath())
        assert.notStrictEqual(dir, earlier)
        assertNewFolder(dir, path.join(base, other))
    })

    it('throws when no new folder can be created', function () {
        fs.writeFileSync(path.join(base, name), '')
        const sandbox = sinon.createSandbox()
        try {
            sandbox.stub(os, 'tmpdir').returns(base)
            sandbox.stub(fs, 'mkdtempSync').throws(new Error('mkdtemp failed'))
            assert.throws(() => ensureTempDirPath(), /cannot be used \(not a folder\); mkdtemp failed/)
        } finally {
            sandbox.restore()
        }
    })

    it('shares the current folder through tempDirPath', function () {
        fs.writeFileSync(path.join(base, name), '')
        const dir = withStubs({ tmpdir: base }, () => ensureTempDirPath())
        assert.strictEqual(tempDirPath, dir)
    })

    it('keeps the Windows folder name and creates nothing', function () {
        const dir = withStubs({ tmpdir: base, platform: 'win32' }, () => ensureTempDirPath())
        assert.strictEqual(dir, path.join(base, 'aws-toolkit-vscode'))
        assert.strictEqual(fs.existsSync(dir), false)
    })

    it('makeTemporaryToolkitFolder creates its folder inside the checked folder', async function () {
        fs.writeFileSync(path.join(base, name), '')
        // The folder is chosen before the first await, so the stubs can be restored before awaiting.
        const pending = withStubs({ tmpdir: base }, () => makeTemporaryToolkitFolder())
        const created = await pending
        assertNewFolder(path.dirname(created), path.join(base, name))
    })

    it('ZipUtil puts its zip folder inside the checked folder', function () {
        fs.writeFileSync(path.join(base, name), '')
        const { zipDir, dir } = withStubs({ tmpdir: base }, () => ({
            zipDir: new ZipUtil().getZipDirPath(FeatureUseCase.CODE_SCAN),
            dir: ensureTempDirPath(),
        }))
        assertNewFolder(dir, path.join(base, name))
        assert.strictEqual(path.dirname(zipDir), dir)
    })

    it('ZipUtil can be created when no folder can be created, and reports it when making the zip', function () {
        fs.writeFileSync(path.join(base, name), '')
        const sandbox = sinon.createSandbox()
        try {
            sandbox.stub(os, 'tmpdir').returns(base)
            sandbox.stub(fs, 'mkdtempSync').throws(new Error('mkdtemp failed'))
            const zipUtil = new ZipUtil()
            assert.throws(() => zipUtil.getZipDirPath(FeatureUseCase.CODE_SCAN), /mkdtemp failed/)
        } finally {
            sandbox.restore()
        }
    })

    it('previewDiff writes its preview file inside the checked folder', async function () {
        const file = await testFolder.write('sample.txt', 'a\n')
        const patch = '--- a/sample.txt\n+++ b/sample.txt\n@@ -1,1 +1,1 @@\n-a\n+b\n'
        try {
            await diffUtilities.previewDiff(file, patch)
            const preview = vscode.window.tabGroups.all
                .flatMap((group) => group.tabs)
                .map((tab) => tab.input)
                .find(
                    (input): input is vscode.TabInputTextDiff =>
                        input instanceof vscode.TabInputTextDiff && input.modified.scheme === amazonQDiffScheme
                )
            assert.ok(preview, 'expected a diff tab for the preview')
            assert.strictEqual(path.dirname(preview.modified.path), ensureTempDirPath())
        } finally {
            await closeAllEditors()
        }
    })
})

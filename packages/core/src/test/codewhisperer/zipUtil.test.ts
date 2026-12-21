/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import vscode from 'vscode'
import sinon from 'sinon'
import { join } from 'path'
import { inspect } from 'util'
import JSZip from 'jszip'
import { getTestWorkspaceFolder } from '../../testInteg/integrationTestsUtilities'
import { ZipUtil } from '../../codewhisperer/util/zipUtil'
import { CodeAnalysisScope, codeScanTruncDirPrefix } from '../../codewhisperer/models/constants'
import { ToolkitError } from '../../shared/errors'
import { fs } from '../../shared/fs/fs'
import { randomUUID } from '../../shared/crypto'
import { ChildProcess } from '../../shared/utilities/processUtils'
import { ZipStream } from '../../shared/utilities/zipStream'
import { TestFolder } from '../testUtil'
import { getTestLogger } from '../globalSetup.test'

describe('zipUtil', function () {
    const workspaceFolder = getTestWorkspaceFolder()
    const appRoot = join(workspaceFolder, 'java11-plain-maven-sam-app')
    const appCodePath = join(appRoot, 'HelloWorldFunction', 'src', 'main', 'java', 'helloworld', 'App.java')
    const appCodePathWithRepeatedProjectName = join(workspaceFolder, 'workspaceFolder', 'App.java')

    describe('getProjectPaths', function () {
        it('Should return the correct project paths', function () {
            const zipUtil = new ZipUtil()
            assert.deepStrictEqual(zipUtil.getProjectPaths(), [workspaceFolder])
        })

        it('Should return the correct project path for unit test generation', function () {
            const zipUtil = new ZipUtil()
            assert.deepStrictEqual(zipUtil.getProjectPath(appCodePath), workspaceFolder)
        })
    })

    describe('generateZip', function () {
        let zipUtil: ZipUtil
        beforeEach(function () {
            zipUtil = new ZipUtil()
        })
        afterEach(function () {
            sinon.restore()
        })

        it('Should generate zip for file scan and return expected metadata', async function () {
            const zipMetadata = await zipUtil.generateZip(vscode.Uri.file(appCodePath), CodeAnalysisScope.FILE_AUTO)
            assert.strictEqual(zipMetadata.lines, 49)
            assert.ok(zipMetadata.rootDir.includes(codeScanTruncDirPrefix))
            assert.ok(zipMetadata.srcPayloadSizeInBytes > 0)
            assert.strictEqual(zipMetadata.scannedFiles.size, 1)
            assert.strictEqual(zipMetadata.buildPayloadSizeInBytes, 0)
            assert.ok(zipMetadata.zipFileSizeInBytes > 0)
            assert.ok(zipMetadata.zipFilePath.includes(codeScanTruncDirPrefix))
        })

        it('Should throw error if payload size limit is reached for file scan', async function () {
            sinon.stub(zipUtil, 'reachSizeLimit').returns(true)

            await assert.rejects(
                () => zipUtil.generateZip(vscode.Uri.file(appCodePath), CodeAnalysisScope.FILE_AUTO),
                new ToolkitError(`Payload size limit reached`, { code: 'FileSizeExceeded' })
            )
        })

        it('Should generate zip for project scan and return expected metadata', async function () {
            const zipMetadata = await zipUtil.generateZip(vscode.Uri.file(appCodePath), CodeAnalysisScope.PROJECT)
            assert.ok(zipMetadata.lines > 0)
            assert.ok(zipMetadata.rootDir.includes(codeScanTruncDirPrefix))
            assert.ok(zipMetadata.srcPayloadSizeInBytes > 0)
            assert.ok(zipMetadata.scannedFiles.size > 0)
            assert.strictEqual(zipMetadata.buildPayloadSizeInBytes, 0)
            assert.ok(zipMetadata.zipFileSizeInBytes > 0)
            assert.ok(zipMetadata.zipFilePath.includes(codeScanTruncDirPrefix))
        })

        it('Should throw error if payload size limit is reached for project scan', async function () {
            sinon.stub(zipUtil, 'reachSizeLimit').returns(true)

            await assert.rejects(
                () => zipUtil.generateZip(vscode.Uri.file(appCodePath), CodeAnalysisScope.PROJECT),
                new ToolkitError('Payload size limit reached', { code: 'ProjectSizeExceeded' })
            )
        })

        it('Should throw error if payload size limit will be reached for project scan', async function () {
            sinon.stub(zipUtil, 'willReachSizeLimit').returns(true)

            await assert.rejects(
                () => zipUtil.generateZip(vscode.Uri.file(appCodePath), CodeAnalysisScope.PROJECT),
                new ToolkitError('Payload size limit reached', { code: 'ProjectSizeExceeded' })
            )
        })

        it('Should throw error if scan type is invalid', async function () {
            await assert.rejects(
                () => zipUtil.generateZip(vscode.Uri.file(appCodePath), 'unknown' as CodeAnalysisScope),
                new ToolkitError('Unknown code analysis scope: unknown')
            )
        })

        it('Should read file content instead of from disk if file is dirty', async function () {
            const zipMetadata = await zipUtil.generateZip(vscode.Uri.file(appCodePath), CodeAnalysisScope.PROJECT)

            const document = await vscode.workspace.openTextDocument(appCodePath)
            await vscode.window.showTextDocument(document)
            void vscode.window.activeTextEditor?.edit((editBuilder) => {
                editBuilder.insert(new vscode.Position(0, 0), '// a comment\n')
            })

            const zipMetadata2 = await new ZipUtil().generateZip(
                vscode.Uri.file(appCodePath),
                CodeAnalysisScope.PROJECT
            )
            assert.equal(zipMetadata2.lines, zipMetadata.lines + 1)
        })

        it('should handle path with repeated project name for file scan', async function () {
            const zipMetadata = await zipUtil.generateZip(
                vscode.Uri.file(appCodePathWithRepeatedProjectName),
                CodeAnalysisScope.FILE_ON_DEMAND
            )

            const zipFileData = await fs.readFileBytes(zipMetadata.zipFilePath)
            const zip = await JSZip.loadAsync(zipFileData)
            const files = Object.keys(zip.files)
            assert.ok(files.includes(join('workspaceFolder', 'workspaceFolder', 'App.java')))
        })

        it('should handle path with repeated project name for project scan', async function () {
            const zipMetadata = await zipUtil.generateZip(
                vscode.Uri.file(appCodePathWithRepeatedProjectName),
                CodeAnalysisScope.PROJECT
            )

            const zipFileData = await fs.readFileBytes(zipMetadata.zipFilePath)
            const zip = await JSZip.loadAsync(zipFileData)
            const files = Object.keys(zip.files)
            assert.ok(files.includes(join('workspaceFolder', 'workspaceFolder', 'App.java')))
        })
    })

    describe('git diff logging', function () {
        class TestZipUtil extends ZipUtil {
            public diffInto(zip: ZipStream, projectPath: string) {
                return this.processCombinedGitDiff(zip, [projectPath], '', CodeAnalysisScope.PROJECT)
            }
        }

        async function git(cwd: string, ...args: string[]) {
            const result = await new ChildProcess('git', args).run({ spawnOptions: { cwd } })
            assert.strictEqual(result.exitCode, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
        }

        it('keeps file content in the uploaded diff but not in logs', async function () {
            const trackedSentinel = `tracked-${randomUUID()}`
            const untrackedSentinel = `untracked-${randomUUID()}`
            const folder = await TestFolder.create()
            const repo = folder.path
            await git(repo, 'init', '-q')
            await folder.write('tracked.py', 'print("base")\n')
            await git(repo, 'add', 'tracked.py')
            await git(
                repo,
                '-c',
                'user.name=test',
                '-c',
                'user.email=test@example.com',
                '-c',
                'commit.gpgsign=false',
                'commit',
                '-q',
                '-m',
                'base'
            )
            await folder.write('tracked.py', `print("base")\nprint("${trackedSentinel}")\n`)
            await folder.write('untracked.py', `print("${untrackedSentinel}")\n`)

            const zip = new ZipStream()
            const writeString = sinon.spy(zip, 'writeString')
            await new TestZipUtil().diffInto(zip, repo)

            const diffWrites = writeString.getCalls().filter((c) => c.args[1] === 'codeDiff/code.diff')
            assert.strictEqual(diffWrites.length, 1)
            const uploadedDiff = diffWrites[0].args[0] as string
            assert.ok(uploadedDiff.includes(trackedSentinel), 'tracked change must stay in the uploaded diff')
            assert.ok(uploadedDiff.includes(untrackedSentinel), 'untracked file must stay in the uploaded diff')

            // Render every entry at every level, objects included, so nothing hides as "[object Object]".
            const logged = getTestLogger()
                .getLoggedEntries()
                .map((e) =>
                    e instanceof Error
                        ? `${e.message}\n${e.stack}`
                        : typeof e === 'string'
                          ? e
                          : inspect(e, { depth: 10 })
                )
            // Also search the joined text, in case a value is split across entries.
            for (const entry of [...logged, logged.join('')]) {
                assert.ok(!entry.includes(trackedSentinel), `log entry leaked tracked content: ${entry}`)
                assert.ok(!entry.includes(untrackedSentinel), `log entry leaked untracked content: ${entry}`)
            }
            assert.ok(
                logged.includes(`Code scan git diff: ${uploadedDiff.length} chars from 1 project(s)`),
                'expected one size-only log line for the git diff'
            )
        })
    })
})

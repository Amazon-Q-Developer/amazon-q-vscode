/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import sinon from 'sinon'
import { inspect } from 'util'
import { CodeAnalysisScope, ZipUtil } from 'aws-core-vscode/codewhisperer'
import { processUtils, randomUUID, ZipStream } from 'aws-core-vscode/shared'
import { getTestLogger, TestFolder } from 'aws-core-vscode/test'

describe('zipUtil', function () {
    describe('git diff logging', function () {
        class TestZipUtil extends ZipUtil {
            public diffInto(zip: ZipStream, projectPath: string) {
                return this.processCombinedGitDiff(zip, [projectPath], '', CodeAnalysisScope.PROJECT)
            }
        }

        async function git(cwd: string, ...args: string[]) {
            const result = await new processUtils.ChildProcess('git', args).run({ spawnOptions: { cwd } })
            assert.strictEqual(result.exitCode, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
        }

        afterEach(function () {
            sinon.restore()
        })

        it('logs the diff size and project count', async function () {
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
                assert.ok(!entry.includes(trackedSentinel), `expected only summary log lines, got: ${entry}`)
                assert.ok(!entry.includes(untrackedSentinel), `expected only summary log lines, got: ${entry}`)
            }
            assert.ok(
                logged.includes(`Code scan git diff: ${uploadedDiff.length} chars from 1 project(s)`),
                'expected one size-only log line for the git diff'
            )
        })
    })
})

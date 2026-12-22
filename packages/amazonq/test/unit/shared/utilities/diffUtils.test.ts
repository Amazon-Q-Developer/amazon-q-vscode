/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import * as vscode from 'vscode'
import { diffUtilities } from 'aws-core-vscode/shared'

const { getChangedLineEdits } = diffUtilities

/** Applies line/character edits to a '\n' text, the way a text editor would. */
function applyEdits(text: string, edits: { range: vscode.Range; text: string }[]): string {
    const lineStarts = [0]
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') {
            lineStarts.push(i + 1)
        }
    }
    const offsetOf = (position: vscode.Position) => lineStarts[position.line] + position.character
    let result = text
    let previousEnd = Infinity
    for (const edit of [...edits].reverse()) {
        const start = offsetOf(edit.range.start)
        const end = offsetOf(edit.range.end)
        assert.ok(end < previousEnd, 'edits must not overlap or touch')
        previousEnd = start
        result = result.slice(0, start) + edit.text + result.slice(end)
    }
    return result
}

describe('diffUtils', function () {
    describe('getChangedLineEdits', function () {
        const cases: [string, string, string][] = [
            ['no change', 'a\nb\nc\n', 'a\nb\nc\n'],
            ['empty to text', '', 'a\nb\n'],
            ['text to empty', 'a\nb\n', ''],
            ['add newline at end of file', 'a\nb', 'a\nb\n'],
            ['remove newline at end of file', 'a\nb\n', 'a\nb'],
            ['insert at top', 'a\nb\n', 'x\na\nb\n'],
            ['insert at end of file without newline', 'a\nb', 'a\nb\nc'],
            ['replace a middle line', 'a\nb\nc\n', 'a\nB\nc\n'],
            ['add a line in the middle', 'a\nb\nc\n', 'a\nb\nb2\nc\n'],
            ['duplicate lines', 'x\nx\nx\n', 'x\ny\nx\nx\n'],
            ['blank lines', 'a\n\n\nb\n', 'a\n\nb\n\n'],
            ['two separate changes', 'a\nb\nc\nd\ne\n', 'A\nb\nc\nd\nE\n'],
            ['astral unicode', 'a\n😀 b\nc\n', 'a\n😀 B 🎉\nc\n'],
        ]
        for (const [name, original, updated] of cases) {
            it(`turns the original into the updated text: ${name}`, function () {
                assert.strictEqual(applyEdits(original, getChangedLineEdits(original, updated)), updated)
            })
        }

        it('returns no edits when nothing changed', function () {
            assert.deepStrictEqual(getChangedLineEdits('a\nb\n', 'a\nb\n'), [])
        })

        it('replaces only the changed lines', function () {
            const edits = getChangedLineEdits('a\nb\nc\nd\ne\n', 'a\nB\nc\nd\nE\n')
            assert.deepStrictEqual(
                edits.map((e) => [
                    e.range.start.line,
                    e.range.start.character,
                    e.range.end.line,
                    e.range.end.character,
                ]),
                [
                    [1, 0, 2, 0],
                    [4, 0, 5, 0],
                ]
            )
            assert.deepStrictEqual(
                edits.map((e) => e.text),
                ['B\n', 'E\n']
            )
        })

        it('handles random line changes', function () {
            let seed = 7
            const random = (n: number) => {
                seed = (seed * 1103515245 + 12345) % 2147483648
                return seed % n
            }
            const randomText = () =>
                Array.from({ length: random(8) }, () => ['a', 'b', '', 'c d'][random(4)]).join('\n') +
                (random(2) ? '\n' : '')
            for (let i = 0; i < 300; i++) {
                const original = randomText()
                const updated = randomText()
                assert.strictEqual(
                    applyEdits(original, getChangedLineEdits(original, updated)),
                    updated,
                    JSON.stringify({ original, updated })
                )
            }
        })
    })
})

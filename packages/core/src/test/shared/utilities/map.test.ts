/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import { NestedMap, RecordMap } from '../../../shared/utilities/map'

class TestInMemoryMap extends NestedMap<string, { a?: string; b: number }> {
    protected override hash(key: string): string {
        return key
    }
    protected override get name(): string {
        return TestInMemoryMap.name
    }
    override get default(): { a?: string; b: number } {
        return { a: undefined, b: 0 }
    }
}

describe(NestedMap.name, () => {
    it('behaves as expected', () => {
        const map = new TestInMemoryMap()

        // exist() returns false if the key does not exist
        assert.deepStrictEqual(map.has('key1'), false)

        // get() returns the default value if the key does not exist
        assert.deepStrictEqual(map.get('key1'), map.default)

        // set() adds a new key
        map.set('key1', { a: 'key1Value', b: 1 })
        assert.deepStrictEqual(map.has('key1'), true)
        assert.deepStrictEqual(map.get('key1'), { a: 'key1Value', b: 1 })

        // set() updates an existing key
        map.set('key1', { a: 'key1ValueUpdated' })
        assert.deepStrictEqual(map.has('key1'), true)
        assert.deepStrictEqual(map.get('key1'), { a: 'key1ValueUpdated', b: 1 })

        // set() another key
        map.set('key2', { a: 'key2Value', b: 2 })

        // First key still exists and so does the new one
        assert.deepStrictEqual(map.has('key1'), true)
        assert.deepStrictEqual(map.has('key2'), true)
        assert.deepStrictEqual(map.get('key1'), { a: 'key1ValueUpdated', b: 1 })
        assert.deepStrictEqual(map.get('key2'), { a: 'key2Value', b: 2 })

        // clear() removes first key
        map.delete('key1', 'removing for test')
        assert.deepStrictEqual(map.has('key1'), false)
        assert.deepStrictEqual(map.get('key1'), map.default)

        // exist() is still true for the second key
        assert.deepStrictEqual(map.has('key2'), true)
        assert.deepStrictEqual(map.get('key2'), { a: 'key2Value', b: 2 })
    })

    it('get() returns an object that later set() calls update', () => {
        const map = new RecordMap<{ traceId?: string; events?: { [name: string]: number } }>()
        map.set('tab1', { traceId: 'trace1', events: { sent: 1 } })

        const stored = map.get('tab1')
        map.set('tab1', { events: { displayed: 2 } })

        assert.strictEqual(map.get('tab1'), stored)
        assert.deepStrictEqual(stored, { traceId: 'trace1', events: { sent: 1, displayed: 2 } })
    })

    it('get() for a missing key returns a new default that set() does not update', () => {
        const map = new TestInMemoryMap()
        const missing = map.get('key1')
        map.set('key1', { a: 'value' })

        assert.deepStrictEqual(missing, map.default)
        assert.deepStrictEqual(map.get('key1'), { a: 'value', b: 0 })
    })

    for (const key of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty']) {
        it(`stores '${key}' as its own key`, () => {
            const map = new RecordMap<{ traceId?: string }>()

            assert.strictEqual(map.has(key), false)
            assert.deepStrictEqual(map.get(key), {})

            map.set(key, { traceId: 'trace1' })
            assert.strictEqual(map.has(key), true)
            assert.deepStrictEqual(map.get(key), { traceId: 'trace1' })
            assert.strictEqual(({} as any).traceId, undefined)
            assert.strictEqual((Object as any).traceId, undefined)
            assert.strictEqual((Object.prototype.toString as any).traceId, undefined)
            assert.strictEqual(map.has('other'), false)

            map.delete(key, 'removing for test')
            assert.strictEqual(map.has(key), false)
            assert.deepStrictEqual(map.get(key), {})
        })
    }

    it('set() deep merges data as before', () => {
        const map = new RecordMap<any>()
        const date = new Date(0)
        const items = [1, 2, 3]

        map.set('key1', { nested: { a: 1, list: [1, 2] }, date, items, missing: undefined })
        map.set('key1', { nested: { b: 2, list: [3] } })

        const stored = map.get('key1')
        assert.deepStrictEqual(stored, { nested: { a: 1, b: 2, list: [3, 2] }, date, items, missing: undefined })
        assert.strictEqual(stored.date, date)
        assert.notStrictEqual(stored.items, items)
    })
})

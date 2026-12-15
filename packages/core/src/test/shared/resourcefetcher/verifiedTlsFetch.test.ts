/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import sinon from 'sinon'
import https from 'https'
import tls from 'tls'
import zlib from 'zlib'
import { EventEmitter } from 'events'
import { Readable } from 'stream'
import { fetchWithVerifiedTls } from '../../../shared/resourcefetcher/verifiedTlsFetch'
import { ProxyUtil } from '../../../shared/utilities/proxyUtil'
import { TestFolder } from '../../testUtil'

type FakeResponse = { status: number; headers?: Record<string, string>; body?: Buffer }

describe('fetchWithVerifiedTls', function () {
    let requests: { url: URL; options: https.RequestOptions }[]
    let responses: (FakeResponse | NodeJS.ErrnoException)[]
    let originalTlsSetting: string | undefined
    let launchCaBundle: sinon.SinonStub<[], string | undefined>

    beforeEach(function () {
        originalTlsSetting = process.env.NODE_TLS_REJECT_UNAUTHORIZED
        requests = []
        responses = []
        launchCaBundle = sinon.stub(ProxyUtil, 'getLaunchCaBundlePath').returns(undefined)
        sinon.stub(https, 'request').callsFake(((url: URL, options: https.RequestOptions, callback: any) => {
            requests.push({ url, options })
            const req = Object.assign(new EventEmitter(), {
                end: () => {
                    const next = responses.shift()!
                    setImmediate(() => {
                        if (next instanceof Error) {
                            req.emit('error', next)
                            return
                        }
                        const res = Object.assign(Readable.from(next.body ? [next.body] : []), {
                            statusCode: next.status,
                            statusMessage: 'status',
                            headers: next.headers ?? {},
                        })
                        callback(res)
                    })
                },
            })
            return req
        }) as any)
    })

    afterEach(function () {
        sinon.restore()
        if (originalTlsSetting === undefined) {
            delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
        } else {
            process.env.NODE_TLS_REJECT_UNAUTHORIZED = originalTlsSetting
        }
    })

    it('checks the server certificate even when NODE_TLS_REJECT_UNAUTHORIZED is 0', async function () {
        // codeql[js/disabling-certificate-validation] Test input: proves the fetcher ignores this setting.
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
        responses.push({ status: 200, headers: { etag: '"1"' }, body: Buffer.from('content') })

        const res = await fetchWithVerifiedTls('https://example.test/file', { headers: { 'If-None-Match': '"0"' } })

        assert.strictEqual(res.status, 200)
        assert.strictEqual(res.headers.get('etag'), '"1"')
        assert.strictEqual(await res.text(), 'content')
        assert.strictEqual(requests[0].options.rejectUnauthorized, true)
        assert.strictEqual(requests[0].options.ca, undefined)
        assert.strictEqual(requests[0].options.headers!['if-none-match'], '"0"')
    })

    it('adds the configured CA bundle to the default certificates', async function () {
        const caPath = await (await TestFolder.create()).write('ca.pem', 'configured CA')
        sinon.stub(ProxyUtil, 'getCertificateAuthorityPath').returns(caPath)
        responses.push({ status: 200, body: Buffer.from('content') })

        await fetchWithVerifiedTls('https://example.test/file')

        const ca = requests[0].options.ca as string[]
        assert.strictEqual(ca[ca.length - 1], 'configured CA')
        assert.ok(ca.includes(tls.rootCertificates[0]))
        assert.strictEqual(requests[0].options.rejectUnauthorized, true)
    })

    it('adds the AWS_CA_BUNDLE file to the default certificates', async function () {
        launchCaBundle.returns(await (await TestFolder.create()).write('bundle.pem', 'bundle CA'))
        responses.push({ status: 200, body: Buffer.from('content') })

        await fetchWithVerifiedTls('https://example.test/file')

        const ca = requests[0].options.ca as string[]
        assert.strictEqual(ca[ca.length - 1], 'bundle CA')
        assert.ok(ca.includes(tls.rootCertificates[0]))
    })

    it('adds both CA files, and a file named by both only once', async function () {
        const folder = await TestFolder.create()
        const caPath = await folder.write('ca.pem', 'configured CA')
        sinon.stub(ProxyUtil, 'getCertificateAuthorityPath').returns(caPath)
        launchCaBundle.returns(await folder.write('bundle.pem', 'bundle CA'))
        responses.push({ status: 200, body: Buffer.from('a') }, { status: 200, body: Buffer.from('b') })

        await fetchWithVerifiedTls('https://example.test/file')
        launchCaBundle.returns(caPath)
        await fetchWithVerifiedTls('https://example.test/file')

        assert.deepStrictEqual((requests[0].options.ca as string[]).slice(-2), ['configured CA', 'bundle CA'])
        const second = requests[1].options.ca as string[]
        assert.strictEqual(second.filter((c) => c === 'configured CA').length, 1)
        assert.ok(!second.includes('bundle CA'))
    })

    it('keeps the default certificates when Node.js cannot list the system certificates', async function () {
        sinon
            .stub(ProxyUtil, 'getCertificateAuthorityPath')
            .returns(await (await TestFolder.create()).write('ca.pem', 'configured CA'))
        sinon.stub(tls as { getCACertificates?: unknown }, 'getCACertificates').value(undefined)
        responses.push({ status: 200, body: Buffer.from('content') })

        await fetchWithVerifiedTls('https://example.test/file')

        assert.strictEqual(requests[0].options.ca, undefined)
        assert.strictEqual(requests[0].options.rejectUnauthorized, true)
    })

    it('does not use an AWS_CA_BUNDLE value set after the extension host started', async function () {
        launchCaBundle.restore()
        const atLaunch = ProxyUtil.getLaunchCaBundlePath()
        const original = process.env.AWS_CA_BUNDLE
        process.env.AWS_CA_BUNDLE = await (await TestFolder.create()).write('later.pem', 'later CA')
        try {
            responses.push({ status: 200, body: Buffer.from('content') })

            await fetchWithVerifiedTls('https://example.test/file')

            assert.strictEqual(ProxyUtil.getLaunchCaBundlePath(), atLaunch)
            assert.ok(!((requests[0].options.ca as string[] | undefined) ?? []).includes('later CA'))
        } finally {
            if (original === undefined) {
                delete process.env.AWS_CA_BUNDLE
            } else {
                process.env.AWS_CA_BUNDLE = original
            }
        }
    })

    it('keeps the default certificates when the CA bundle cannot be read', async function () {
        sinon.stub(ProxyUtil, 'getCertificateAuthorityPath').returns('/does/not/exist/ca.pem')
        responses.push({ status: 200, body: Buffer.from('content') })

        await fetchWithVerifiedTls('https://example.test/file')

        assert.strictEqual(requests[0].options.ca, undefined)
        assert.strictEqual(requests[0].options.rejectUnauthorized, true)
    })

    it('follows redirects with the same certificate check', async function () {
        responses.push({ status: 302, headers: { location: '/moved' } }, { status: 200, body: Buffer.from('moved') })

        const res = await fetchWithVerifiedTls('https://example.test/file')

        assert.strictEqual(await res.text(), 'moved')
        assert.deepStrictEqual(
            requests.map((r) => [r.url.href, r.options.rejectUnauthorized]),
            [
                ['https://example.test/file', true],
                ['https://example.test/moved', true],
            ]
        )
    })

    it('does not follow a redirect to a non-HTTPS URL', async function () {
        responses.push({ status: 302, headers: { location: 'http://example.test/file' } })

        await assert.rejects(fetchWithVerifiedTls('https://example.test/file'), /non-HTTPS/)
    })

    it('decodes a gzip response and returns no content for 304', async function () {
        responses.push(
            { status: 200, headers: { 'content-encoding': 'gzip' }, body: zlib.gzipSync('{"a":1}') },
            { status: 304, headers: { etag: '"1"' } }
        )

        assert.strictEqual(await (await fetchWithVerifiedTls('https://example.test/manifest.json')).text(), '{"a":1}')
        const notModified = await fetchWithVerifiedTls('https://example.test/manifest.json')
        assert.strictEqual(notModified.status, 304)
        assert.strictEqual(await notModified.text(), '')
    })

    it('rejects when the certificate check fails', async function () {
        responses.push(Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }))

        await assert.rejects(
            fetchWithVerifiedTls('https://example.test/file'),
            (e: NodeJS.ErrnoException) =>
                e.message === 'request to https://example.test/file failed, reason: self-signed certificate' &&
                e.code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
        )
    })
})

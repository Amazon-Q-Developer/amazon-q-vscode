/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert'
import sinon from 'sinon'
import path from 'path'
import AdmZip from 'adm-zip'
import { Range } from 'semver'
import { LanguageServerResolver } from '../../../shared/lsp/lspResolver'
import { LspVersion, Manifest, TargetContent } from '../../../shared/lsp/types'
import { ManifestLocation } from '../../../shared/telemetry'
import fs from '../../../shared/fs/fs'
import request from '../../../shared/request'
import { createHash } from '../../../shared/crypto'
import { fetchWithVerifiedTls } from '../../../shared/resourcefetcher/verifiedTlsFetch'
import { ToolkitError } from '../../../shared/errors'
import { TestFolder } from '../../testUtil'

type Files = Record<string, Buffer>

function zipWith(name: string, content: string) {
    const zip = new AdmZip()
    zip.addFile(name, Buffer.from(content))
    return zip.toBuffer()
}

function serverFiles(tag: string): Files {
    return { 'servers.zip': zipWith('server.js', `${tag} server`), 'clients.zip': zipWith('ui.js', `${tag} ui`) }
}

const expected = { '1.0.0': serverFiles('1.0.0'), '1.1.0': serverFiles('1.1.0') }
const changed = serverFiles('changed')

function contents(version: '1.0.0' | '1.1.0', hashes?: (filename: string) => string[] | undefined): TargetContent[] {
    return Object.entries(expected[version]).map(([filename, data]) => ({
        filename,
        url: `https://artifacts.test/${version}/${filename}`,
        hashes: hashes ? (hashes(filename) as string[]) : [createHash('sha384', data)],
        bytes: data.length,
    }))
}

function lspVersion(serverVersion: string, targetContents: TargetContent[]): LspVersion {
    return {
        serverVersion,
        isDelisted: false,
        targets: [
            {
                platform: process.platform === 'win32' ? 'windows' : process.platform,
                arch: process.arch,
                contents: targetContents,
            },
        ],
    }
}

function manifest(location: ManifestLocation, versions: LspVersion[]): Manifest {
    return {
        manifestSchemaVersion: '1.0.0',
        artifactId: 'artifact-id',
        artifactDescription: 'artifact-description',
        isManifestDeprecated: false,
        versions,
        location,
    }
}

describe('LanguageServerResolver', function () {
    let downloadFolder: string
    let served: Record<string, Buffer>
    let fetchStub: sinon.SinonStub

    beforeEach(async function () {
        downloadFolder = (await TestFolder.create()).path
        sinon.stub(LanguageServerResolver.prototype, 'defaultDownloadFolder').returns(downloadFolder)
        served = {}
        fetchStub = sinon.stub(request, 'fetch').callsFake((_method, url) => {
            const data = served[url]
            const response = data
                ? { ok: true, status: 200, body: {}, arrayBuffer: async () => data }
                : { ok: false, status: 404 }
            return { response: Promise.resolve(response), cancel: () => {} } as any
        })
    })

    afterEach(function () {
        sinon.restore()
    })

    function serve(version: '1.0.0' | '1.1.0', files: Files) {
        for (const [filename, data] of Object.entries(files)) {
            served[`https://artifacts.test/${version}/${filename}`] = data
        }
    }

    async function writeCache(version: string, files: Files) {
        await fs.mkdir(path.join(downloadFolder, version))
        for (const [filename, data] of Object.entries(files)) {
            await fs.writeFile(path.join(downloadFolder, version, filename), data)
        }
    }

    async function cachedServer(version: string) {
        return fs.readFileText(path.join(downloadFolder, version, 'servers', 'server.js'))
    }

    function resolve(m: Manifest) {
        return new LanguageServerResolver(
            m,
            'testLs',
            new Range('1.x'),
            'https://manifest.test/manifest.json'
        ).resolve()
    }

    it('installs a version whose files match the manifest hashes', async function () {
        serve('1.1.0', expected['1.1.0'])
        const result = await resolve(manifest('remote', [lspVersion('1.1.0', contents('1.1.0'))]))

        assert.strictEqual(result.location, 'remote')
        assert.strictEqual(result.version, '1.1.0')
        assert.strictEqual(await cachedServer('1.1.0'), '1.1.0 server')
        assert.ok(fetchStub.getCalls().every((call) => call.args[3] === fetchWithVerifiedTls))
    })

    for (const [name, hashes] of [
        ['empty hashes', () => []],
        ['no hashes field', () => undefined],
        ['an empty hash', () => ['']],
    ] as const) {
        it(`does not install a version with ${name}`, async function () {
            serve('1.1.0', changed)
            await assert.rejects(
                resolve(manifest('remote', [lspVersion('1.1.0', contents('1.1.0', hashes))])),
                (e: ToolkitError) => e.code === 'NetworkConnectivityError'
            )
            assert.strictEqual(fetchStub.callCount, 0)
            assert.strictEqual(await fs.existsDir(path.join(downloadFolder, '1.1.0')), false)
        })
    }

    it('falls back to an older cached version when a downloaded file does not match its hash', async function () {
        await writeCache('1.0.0', expected['1.0.0'])
        serve('1.1.0', { ...expected['1.1.0'], 'clients.zip': changed['clients.zip'] })
        const result = await resolve(
            manifest('remote', [lspVersion('1.1.0', contents('1.1.0')), lspVersion('1.0.0', contents('1.0.0'))])
        )

        assert.strictEqual(result.location, 'fallback')
        assert.strictEqual(result.version, '1.0.0')
        assert.strictEqual(await fs.existsDir(path.join(downloadFolder, '1.1.0')), false)
    })

    it('reuses cached files that match a manifest from the server', async function () {
        await writeCache('1.1.0', expected['1.1.0'])
        const result = await resolve(manifest('remote', [lspVersion('1.1.0', contents('1.1.0'))]))

        assert.strictEqual(result.location, 'cache')
        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('downloads again when the cached files do not match a manifest from the server', async function () {
        await writeCache('1.1.0', changed)
        serve('1.1.0', expected['1.1.0'])
        const result = await resolve(manifest('remote', [lspVersion('1.1.0', contents('1.1.0'))]))

        assert.strictEqual(result.location, 'remote')
        assert.strictEqual(await cachedServer('1.1.0'), '1.1.0 server')
    })

    it('uses the cached files as they are with the stored manifest', async function () {
        await writeCache('1.1.0', changed)
        const result = await resolve(manifest('cache', [lspVersion('1.1.0', contents('1.1.0'))]))

        assert.strictEqual(result.location, 'cache')
        assert.strictEqual(await cachedServer('1.1.0'), 'changed server')
        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('falls back to an older cached version when the download fails', async function () {
        await writeCache('1.0.0', expected['1.0.0'])
        const result = await resolve(
            manifest('remote', [lspVersion('1.1.0', contents('1.1.0')), lspVersion('1.0.0', contents('1.0.0'))])
        )

        assert.strictEqual(result.location, 'fallback')
        assert.strictEqual(result.version, '1.0.0')
    })

    it('does not fall back to an older cached version that does not match a manifest from the server', async function () {
        await writeCache('1.0.0', changed)
        await assert.rejects(
            resolve(
                manifest('remote', [lspVersion('1.1.0', contents('1.1.0')), lspVersion('1.0.0', contents('1.0.0'))])
            ),
            (e: ToolkitError) => e.code === 'IncompatibleVersion'
        )
    })
})

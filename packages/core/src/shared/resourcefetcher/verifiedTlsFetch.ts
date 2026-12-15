/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import * as http from 'http'
import * as https from 'https'
import * as zlib from 'zlib'
import { pipeline, Readable } from 'stream'
import crossFetch, { Headers as FetchHeaders, Response as FetchResponse } from 'cross-fetch'
import fs from '../fs/fs'
import { getLogger } from '../logger/logger'
import { ProxyUtil } from '../utilities/proxyUtil'

/** Same limit as node-fetch, which `cross-fetch` uses in Node.js. */
const maxRedirects = 20
const redirectStatusCodes = [301, 302, 303, 307, 308]
/** Each problem is logged once per session, since failed requests are retried. */
const reported = new Set<string>()

/**
 * `fetch` for HTTPS URLs that always checks the server certificate, also when `NODE_TLS_REJECT_UNAUTHORIZED=0` is set.
 * The TLS options are passed to `https.request` itself because VS Code's proxy support replaces any custom agent.
 */
export async function fetchWithVerifiedTls(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    let url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.protocol !== 'https:') {
        return crossFetch(input, init)
    }

    const ca = await getCertificateAuthorities()
    const headers: http.OutgoingHttpHeaders = { accept: '*/*', 'accept-encoding': 'gzip,deflate', connection: 'close' }
    // Headers is not iterable with the "dom" lib typings this package compiles with.
    // eslint-disable-next-line unicorn/no-array-for-each
    new FetchHeaders(init.headers).forEach((value, name) => {
        headers[name] = value
    })
    const method = init.method ?? 'GET'
    const options: https.RequestOptions = {
        method,
        headers,
        signal: init.signal ?? undefined,
        rejectUnauthorized: true,
        ca,
    }

    for (let redirects = 0; ; redirects++) {
        const res = await send(url, options)
        const location = res.headers.location
        if (!redirectStatusCodes.includes(res.statusCode ?? 0) || !location) {
            return toResponse(res, url, method)
        }
        res.resume()
        if (redirects >= maxRedirects) {
            throw new Error(`maximum redirect reached at: ${url.href}`)
        }
        url = new URL(location, url)
        if (url.protocol !== 'https:') {
            throw new Error(`redirect to a non-HTTPS URL is not followed: ${url.href}`)
        }
    }
}

function firstReport(key: string) {
    const first = !reported.has(key)
    reported.add(key)
    return first
}

function send(url: URL, options: https.RequestOptions): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
        const req = https.request(url, options, resolve)
        req.on('error', (err: NodeJS.ErrnoException) => {
            if (/CERT|UNABLE_TO_VERIFY/.test(err.code ?? '') && firstReport(url.host)) {
                getLogger().warn(
                    `Could not verify the TLS certificate of ${url.host} (${err.message}). To trust a proxy certificate, add it to the operating system's certificate store or set "amazonQ.proxy.certificateAuthority".`
                )
            }
            reject(err.name === 'AbortError' ? err : toFetchError(url, err))
        })
        req.end()
    })
}

/** Same shape as node-fetch's error, so failures read the same in logs and telemetry. */
function toFetchError(url: URL, err: NodeJS.ErrnoException) {
    return Object.assign(new Error(`request to ${url.href} failed, reason: ${err.message}`), {
        name: 'FetchError',
        type: 'system',
        code: err.code,
        errno: err.errno,
    })
}

function toResponse(res: http.IncomingMessage, url: URL, method: string): Response {
    const status = res.statusCode ?? 0
    const headers = new FetchHeaders()
    for (const [name, value] of Object.entries(res.headers)) {
        for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
            headers.append(name, v)
        }
    }
    const hasBody = method !== 'HEAD' && status !== 204 && status !== 304
    const body = hasBody ? decode(res, res.headers['content-encoding']) : res
    return new FetchResponse(
        body as unknown as BodyInit,
        {
            status,
            statusText: res.statusMessage,
            headers,
            url: url.href,
        } as ResponseInit
    )
}

/** Decompresses the body the same way node-fetch does for the encodings it accepts. */
function decode(res: http.IncomingMessage, encoding: string | undefined): Readable {
    // pipeline() destroys the returned stream with the error, so the body read rejects.
    const onError = () => {}
    switch (encoding?.trim().toLowerCase()) {
        case 'gzip':
        case 'x-gzip':
            return pipeline(
                res,
                zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH }),
                onError
            )
        case 'deflate':
        case 'x-deflate':
            return pipeline(res, zlib.createInflate(), onError)
        case 'br':
            return pipeline(res, zlib.createBrotliDecompress(), onError)
        default:
            return res
    }
}

/**
 * Without an extra CA bundle the request keeps the default trust store, to which VS Code adds the operating system
 * certificates. Setting `ca` replaces that store, so the defaults and system certificates are listed explicitly.
 */
async function getCertificateAuthorities(): Promise<string[] | undefined> {
    const sources: [name: string, path: string | undefined][] = [
        ['"amazonQ.proxy.certificateAuthority"', ProxyUtil.getCertificateAuthorityPath()],
        ['AWS_CA_BUNDLE', ProxyUtil.getLaunchCaBundlePath()],
    ]
    const extra: string[] = []
    const read = new Set<string>()
    for (const [name, path] of sources) {
        if (!path || read.has(path)) {
            continue
        }
        read.add(path)
        try {
            extra.push(await fs.readFileText(path))
        } catch (e) {
            if (firstReport(path)) {
                getLogger().warn(`Could not read ${name} file ${path}: %s`, e)
            }
        }
    }
    if (extra.length === 0) {
        return undefined
    }
    // Required here so the web bundle never loads it.
    const tls: typeof import('tls') = require('tls')
    const getCACertificates = (tls as { getCACertificates?: (type: 'default' | 'system') => string[] })
        .getCACertificates
    if (!getCACertificates) {
        // Older Node.js cannot list the system certificates, so keep the default store that VS Code adds them to.
        return undefined
    }
    let system: string[] = []
    try {
        system = getCACertificates('system')
    } catch (e) {
        getLogger().debug('Could not load system certificates: %s', e)
    }
    return [...getCACertificates('default'), ...system, ...extra]
}

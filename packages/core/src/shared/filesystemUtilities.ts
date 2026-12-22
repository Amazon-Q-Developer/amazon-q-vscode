/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'crypto'
import * as os from 'os'
import * as path from 'path'
import * as vscode from 'vscode'
import { getLogger } from './logger/logger'
import * as pathutils from './utilities/pathUtils'
import globals from '../shared/extensionGlobals'
import fs from '../shared/fs/fs'
import { ToolkitError } from './errors'
import * as nodeFs from 'fs/promises'
// eslint-disable-next-line no-restricted-imports
import {
    closeSync,
    constants,
    fchmodSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
} from 'fs'

// Still following the old repo as folder name for backward compatibility
const tempDirName = 'aws-toolkit-vscode'

/**
 * Root folder for temporary files. Use {@link ensureTempDirPath} to get it before creating anything in it.
 */
export let tempDirPath = defaultTempDirPath()

/** A folder as `lstat` saw it right after {@link ensureTempDirPath} created it. */
type CreatedFolder = { prefix: string; path: string; dev: number; ino: number; uid: number; mode: number }
let newTempDir: CreatedFolder | undefined

function defaultTempDirPath(): string {
    const uid = process.platform === 'win32' ? undefined : process.geteuid?.()
    return path.join(os.tmpdir(), uid === undefined ? tempDirName : `${tempDirName}-${uid}`)
}

/**
 * Returns the root folder for temporary files, creating it when needed.
 *
 * Windows: `%TEMP%\aws-toolkit-vscode`, which is per-user. It is neither created nor checked.
 * Other platforms: `<os.tmpdir()>/aws-toolkit-vscode-<euid>`, created with mode 0o700 and checked on every call.
 * Read and search access of group and others is removed from an existing folder. A symbolic link, a non-folder,
 * a folder with a different owner and a folder that group or others can write are not used: the call then logs a
 * warning and returns another folder (`aws-toolkit-vscode-<euid>-XXXXXX`): one an earlier session made that passes
 * the same checks, or else a new one from `mkdtemp`. Later calls reuse it while it is unchanged.
 *
 * @throws the `mkdtemp` error, with the reason for the other folder added to its message, when no folder can be created.
 */
export function ensureTempDirPath(): string {
    // No Node.js file system (web mode).
    if (process.platform === 'win32' || typeof openSync !== 'function') {
        tempDirPath = defaultTempDirPath()
        return tempDirPath
    }

    // The effective uid owns the folders this process creates.
    const uid = process.geteuid?.()
    const flags = folderOpenFlags()
    let problem: string
    if (uid === undefined) {
        problem = 'the user id is unknown'
    } else if (flags === undefined) {
        problem = 'the platform lacks the O_DIRECTORY or O_NOFOLLOW open flag'
    } else {
        const dir = defaultTempDirPath()
        const dirProblem = makeOwnerOnlyFolder(dir, flags, uid)
        if (dirProblem === undefined) {
            tempDirPath = dir
            return dir
        }
        problem = `${dir} cannot be used (${dirProblem})`
    }

    // A new folder that is gone or changed is never used again or recreated by name.
    const prefix = `${defaultTempDirPath()}-`
    if (newTempDir === undefined || newTempDir.prefix !== prefix || !isUnchanged(newTempDir)) {
        newTempDir = undefined
        getLogger().warn('Using another temporary folder because %s', problem)
        try {
            const earlier = uid !== undefined && flags !== undefined ? findEarlierFolder(prefix, flags, uid) : undefined
            const dir = earlier ?? mkdtempSync(prefix)
            const stats = lstatSync(dir)
            newTempDir = { prefix, path: dir, dev: stats.dev, ino: stats.ino, uid: stats.uid, mode: stats.mode }
        } catch (error) {
            if (error instanceof Error) {
                error.message = `${problem}; ${error.message}`
            }
            throw error
        }
    }
    tempDirPath = newTempDir.path
    return tempDirPath
}

// Flags that make the open fail on a symbolic link or a non-folder, so the checks see the folder itself at the time
// of the call. Undefined where the platform lacks either flag, since the open would then follow a link.
function folderOpenFlags(): number | undefined {
    const { O_RDONLY: readOnly, O_DIRECTORY: directory, O_NOFOLLOW: noFollow } = constants
    return directory && noFollow ? readOnly | directory | noFollow : undefined
}

// Returns a folder that an earlier session made with `mkdtemp(prefix)` and that passes the same checks as the default
// folder, so each session does not leave another folder behind. Nothing is created or removed here.
function findEarlierFolder(prefix: string, flags: number, uid: number): string | undefined {
    const parent = path.dirname(prefix)
    const start = path.basename(prefix)
    let names: string[]
    try {
        names = readdirSync(parent)
    } catch {
        return undefined
    }
    const earlier = names.filter((n) => n.startsWith(start) && /^[A-Za-z0-9]{6}$/.test(n.slice(start.length))).sort()
    return earlier
        .map((n) => path.join(parent, n))
        .find((dir) => makeOwnerOnlyFolder(dir, flags, uid, false) === undefined)
}

// Creates `dir` with mode 0o700 if it is missing (when `create` is true), and removes read and search access of group
// and others from an existing one. Returns why `dir` cannot be used, or undefined once it is a folder owned by `uid`
// that only its owner can access.
function makeOwnerOnlyFolder(dir: string, flags: number, uid: number, create = true): string | undefined {
    let fd: number
    try {
        fd = openSync(dir, flags)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) {
            return describeEntry(dir, error)
        }
        try {
            mkdirSync(dir, { recursive: true, mode: 0o700 })
            // The name may have been created by someone else since the failed open, so check what is there now.
            fd = openSync(dir, flags)
        } catch (error) {
            return describeEntry(dir, error)
        }
    }
    try {
        const stats = fstatSync(fd)
        if (stats.uid !== uid) {
            return `owned by uid ${stats.uid}`
        }
        // Entries others added while they could write here would stay, so such a folder is not used.
        if ((stats.mode & 0o022) !== 0) {
            return `writable by group or others, mode ${(stats.mode & 0o777).toString(8)}`
        }
        if ((stats.mode & 0o055) !== 0) {
            fchmodSync(fd, 0o700)
            getLogger().warn('Removed group and other access from temporary folder %s', dir)
        }
        return undefined
    } catch (error) {
        return describeError(error)
    } finally {
        closeSync(fd)
    }
}

// Names what is in place of a folder that cannot be opened: the open reports a symbolic link as ELOOP or ENOTDIR.
function describeEntry(dir: string, error: unknown): string {
    try {
        const stats = lstatSync(dir)
        if (stats.isSymbolicLink()) {
            return 'a symbolic link'
        }
        if (!stats.isDirectory()) {
            return 'not a folder'
        }
    } catch {
        // Report the open error instead.
    }
    return describeError(error)
}

function describeError(error: unknown): string {
    return (error as NodeJS.ErrnoException)?.code ?? String(error)
}

// True while `created` still looks as it did when it was created: a folder, not a symbolic link, with the same
// inode, owner and mode.
function isUnchanged(created: CreatedFolder): boolean {
    try {
        const stats = lstatSync(created.path)
        return (
            stats.isDirectory() &&
            stats.dev === created.dev &&
            stats.ino === created.ino &&
            stats.uid === created.uid &&
            stats.mode === created.mode
        )
    } catch {
        return false
    }
}

export async function getDirSize(dirPath: string, startTime: number, duration: number): Promise<number> {
    if (performance.now() - startTime > duration) {
        getLogger().warn('getDirSize: exceeds time limit')
        return 0
    }
    const files = await fs.readdir(dirPath)
    const fileSizes = files.map(async (file) => {
        const [fileName, type] = file
        const filePath = path.join(dirPath, fileName)

        if (type === vscode.FileType.SymbolicLink) {
            return 0
        }
        if (type === vscode.FileType.Directory) {
            return getDirSize(filePath, startTime, duration)
        }
        if (type === vscode.FileType.File) {
            const stat = await fs.stat(filePath)
            return stat.size
        }

        return 0
    })
    return (await Promise.all(fileSizes)).reduce((accumulator, size) => accumulator + size, 0)
}

async function downloadsDir(): Promise<string> {
    const downloadPath = path.join(os.homedir(), 'Downloads')
    if (await fs.existsDir(downloadPath)) {
        return downloadPath
    } else {
        return os.tmpdir()
    }
}

/**
 * @deprecated use {@link fs} exist methods instead.
 * Checks if file or directory `p` exists.
 *
 * TODO: optionally check read/write permissions and return a granular status.
 */
export async function fileExists(p: string): Promise<boolean> {
    try {
        return fs.exists(p)
    } catch (err) {
        return false
    }

    return true
}

/**
 * @deprecated use {@link fs} exist methods instead.
 */
export async function readFileAsString(pathLike: string): Promise<string> {
    return fs.readFileText(pathLike)
}

/**
 * Best-effort delete a folder recursively. Will not throw if it fails.
 * @param folder The path to the folder to delete
 */
export async function tryRemoveFolder(folder?: string): Promise<boolean> {
    try {
        // if null or empty, no issues
        if (!folder) {
            getLogger().warn('tryRemoveFolder: no folder given')
            return false
        }
        await fs.delete(folder, { recursive: true, force: true })
    } catch (err) {
        getLogger().warn('tryRemoveFolder: failed to delete directory "%s": %O', folder, err as Error)
        return false
    }
    return true
}

/** Note: In tests use `createTestWorkspaceFolder` instead. */
export const makeTemporaryToolkitFolder = async (...relativePathParts: string[]) => {
    if (relativePathParts.length === 0) {
        relativePathParts.push('vsctk')
    }

    // Add random characters to the leaf folder to ensure it is unique
    relativePathParts[relativePathParts.length - 1] =
        relativePathParts[relativePathParts.length - 1] + crypto.randomBytes(4).toString('hex')

    const tmpPath = path.join(ensureTempDirPath(), ...relativePathParts)
    await fs.mkdir(tmpPath)
    return tmpPath
}

/**
 * Returns `true` if path `p` is a descendant of directory `d` (or if they are
 * identical).
 *
 * Only the logical structure is checked; the paths are not checked for
 * existence on the filesystem.
 *
 * @param d  Path to a directory.
 * @param p  Path to file or directory to test.
 */
export function isInDirectory(d: string, p: string): boolean {
    if (d === '' || p === '') {
        return true
    }
    const parentDirPieces = pathutils.normalizeSeparator(d).split('/')
    const containedPathPieces = pathutils.normalizeSeparator(p).split('/')

    if (parentDirPieces.length > containedPathPieces.length) {
        return false
    }

    // Remove final empty element(s), if `d` ends with slash(es).
    while (parentDirPieces.length > 0 && parentDirPieces[parentDirPieces.length - 1] === '') {
        parentDirPieces.pop()
    }
    const caseInsensitive = os.platform() === 'win32'

    return parentDirPieces.every((value, index) => {
        return caseInsensitive
            ? value.toLowerCase() === containedPathPieces[index].toLowerCase()
            : value === containedPathPieces[index]
    })
}

/**
 *
 * @returns file distance between fileA and fileB
 * For example:
 * The file distance between A/B/C.java and A/B/D.java is 0
 * The file distance between A/B/C.java and A/D.java is 1
 */
export function getFileDistance(fileA: string, fileB: string): number {
    let filePathA = pathutils.normalize(fileA).split('/')
    filePathA = filePathA.slice(0, filePathA.length - 1)

    let filePathB = pathutils.normalize(fileB).split('/')
    filePathB = filePathB.slice(0, filePathB.length - 1)

    let i = 0
    while (i < Math.min(filePathA.length, filePathB.length)) {
        const dir1 = filePathA[i]
        const dir2 = filePathB[i]

        if (dir1 !== dir2) {
            break
        }

        i++
    }

    return filePathA.slice(i).length + filePathB.slice(i).length
}

/**
 * Returns `name.suffix` if it does not already exist in directory `dir`, else appends
 * a number ("foo-1.txt", "foo-2.txt", etc.).
 *
 * To avoid excessive filesystem activity, if all filenames up to `max` exist,
 * the function instead appends a random string.
 *
 * @param dir  Path to a directory
 * @param name  Filename without extension
 * @param suffix  Filename suffix, typically an extension (".txt"), may be empty
 * @param max  Stop searching if all permutations up to this number exist
 */
export async function getNonexistentFilename(
    dir: string,
    name: string,
    suffix: string,
    max: number = 99
): Promise<string> {
    if (!name) {
        throw new Error(`name is empty`)
    }
    if (!(await fs.existsDir(dir))) {
        throw new Error(`directory does not exist: ${dir}`)
    }
    for (let i = 0; true; i++) {
        const filename =
            i === 0 ? `${name}${suffix}` : `${name}-${i < max ? i : crypto.randomBytes(4).toString('hex')}${suffix}`
        const fullpath = path.join(dir, filename)
        if (!(await fs.exists(fullpath)) || i >= max + 99) {
            return filename
        }
    }
}

/**
 * Searches for existence of at least one file with the passed suffix
 * @param dir Directory to search
 * @param suffix Suffix to look for (ex.".ts")
 * @param exclude Pattern to ignore
 * @returns True if at least one file is found with given suffix
 */
export async function hasFileWithSuffix(dir: string, suffix: string, exclude?: vscode.GlobPattern): Promise<boolean> {
    const searchFolder = `${dir}**/*${suffix}`
    const matchedFiles = await vscode.workspace.findFiles(searchFolder, exclude, 1)
    return matchedFiles.length > 0
}

/**
 * @returns  A string path to the last locally stored download location. If none, returns the users 'Downloads' directory path.
 */
export async function getDefaultDownloadPath(): Promise<string> {
    const lastUsedPath = globals.globalState.get('aws.downloadPath')
    if (lastUsedPath) {
        if (typeof lastUsedPath === 'string') {
            return lastUsedPath
        }
        getLogger().error('Expected "aws.downloadPath" to be string, got %O', typeof lastUsedPath)
    }
    return downloadsDir()
}

export async function setDefaultDownloadPath(downloadPath: string) {
    try {
        if (await fs.existsDir(downloadPath)) {
            await globals.globalState.update('aws.downloadPath', downloadPath)
        } else {
            await globals.globalState.update('aws.downloadPath', path.dirname(downloadPath))
        }
    } catch (err) {
        getLogger().error('Error while setting "aws.downloadPath": %O', err as Error)
    }
}

const FileSystemStabilityExceptionId = 'FileSystemStabilityException'
const FileSystemStabilityException = ToolkitError.named(FileSystemStabilityExceptionId)

/**
 * Run this function to validate common file system calls/flows, ensuring they work
 * as expected.
 *
 * The intent of this function is to catch potential fs issues early,
 * testing common cases of fs usage. We need this since each machine can behave
 * differently depending on things like OS, permissions, disk speed, ...
 *
 * @throws a {@link FileSystemStabilityException} which wraps the underlying failed fs operation error.
 */
export async function throwOnUnstableFileSystem(tmpRoot: string = ensureTempDirPath()) {
    const tmpFolder = path.join(tmpRoot, `validateStableFS-${crypto.randomBytes(4).toString('hex')}`)
    const tmpFile = path.join(tmpFolder, 'file.txt')

    try {
        // test basic folder operations
        await withFailCtx('mkdirInitial', () => fs.mkdir(tmpFolder))
        // Verifies that we do not throw if the dir exists and we try to make it again
        await withFailCtx('mkdirButAlreadyExists', () => fs.mkdir(tmpFolder))
        // Test subfolder creation. Based on telemetry it looks like the vsc mkdir may be flaky
        // when creating subfolders. Hopefully this gives us some useful information.
        const subfolderRoot = path.join(tmpFolder, 'a')
        const subfolderPath = path.join(subfolderRoot, 'b/c/d/e')
        await withFailCtx('mkdirSubfolderNode', () => nodeFs.mkdir(subfolderPath, { recursive: true }))
        await withFailCtx('rmdirInitialForNode', () => fs.delete(subfolderRoot, { recursive: true }))
        await withFailCtx('mkdirSubfolderVsc', () => fs.mkdir(subfolderPath))
        await withFailCtx('rmdirInitialForVsc', () => fs.delete(subfolderRoot, { recursive: true }))

        // test basic file operations
        await withFailCtx('mkdirForFileOpsTest', () => fs.mkdir(tmpFolder))
        await withFailCtx('writeFile1', () => fs.writeFile(tmpFile, 'test1'))
        await withFailCtx('readFile1', async () => {
            const text = await fs.readFileText(tmpFile)
            if (text !== 'test1') {
                throw new Error(`Unexpected file contents: "${text}"`)
            }
        })
        // overwrite the file content multiple times
        await withFailCtx('writeFile2', () => fs.writeFile(tmpFile, 'test2'))
        await withFailCtx('writeFile3', () => fs.writeFile(tmpFile, 'test3'))
        await withFailCtx('writeFile4', () => fs.writeFile(tmpFile, 'test4'))
        await withFailCtx('writeFile5', () => fs.writeFile(tmpFile, 'test5'))
        await withFailCtx('readFile5', async () => {
            const text = await fs.readFileText(tmpFile)
            if (text !== 'test5') {
                throw new Error(`Unexpected file contents after multiple writes: "${text}"`)
            }
        })
        // write a large file, ensuring we are not near a space limit
        await withFailCtx('writeFileLarge', () => fs.writeFile(tmpFile, 'a'.repeat(1000)))
        // test concurrent reads on a file
        await withFailCtx('writeFileConcurrencyTest', () => fs.writeFile(tmpFile, 'concurrencyTest'))
        const result = await Promise.all([
            withFailCtx('readFileConcurrent1', () => fs.readFileText(tmpFile)),
            withFailCtx('readFileConcurrent2', () => fs.readFileText(tmpFile)),
            withFailCtx('readFileConcurrent3', () => fs.readFileText(tmpFile)),
            withFailCtx('readFileConcurrent4', () => fs.readFileText(tmpFile)),
            withFailCtx('readFileConcurrent5', () => fs.readFileText(tmpFile)),
        ])
        if (result.some((text) => text !== 'concurrencyTest')) {
            throw new Error(`Unexpected concurrent file reads: ${result}`)
        }
        // test deleting a file
        await withFailCtx('deleteFileInitial', () => fs.delete(tmpFile))
        await withFailCtx('writeFileAfterDelete', () => fs.writeFile(tmpFile, 'afterDelete'))
        await withFailCtx('readNewFileAfterDelete', async () => {
            const text = await fs.readFileText(tmpFile)
            if (text !== 'afterDelete') {
                throw new Error(`Unexpected file content after writing to deleted file: "${text}"`)
            }
        })
        await withFailCtx('deleteFileFully', () => fs.delete(tmpFile))
        await withFailCtx('notExistsFileAfterDelete', async () => {
            const res = await fs.exists(tmpFile)
            if (res) {
                throw new Error(`Expected file to NOT exist: "${tmpFile}"`)
            }
        })

        // test rename
        await withFailCtx('writeFileForRename', () => fs.writeFile(tmpFile, 'TestingRename'))
        const tmpFileRenamed = tmpFile + '.renamed'
        await withFailCtx('renameFile', () => fs.rename(tmpFile, tmpFileRenamed))
        await withFailCtx('existsRenamedFile', async () => {
            const res = await fs.exists(tmpFileRenamed)
            if (!res) {
                throw new Error(`Expected RENAMED file to exist: "${tmpFileRenamed}"`)
            }
        })
        await withFailCtx('writeToRenamedFile', async () => fs.writeFile(tmpFileRenamed, 'hello'))
        await withFailCtx('readFromRenamedFile', async () => {
            const res = await fs.readFileText(tmpFileRenamed)
            if (res !== 'hello') {
                throw new Error(`Expected RENAMED file to be writable: "${tmpFileRenamed}"`)
            }
        })
        await withFailCtx('renameFileReset', () => fs.rename(tmpFileRenamed, tmpFile))
        await withFailCtx('renameFileResetExists', async () => {
            const res = await fs.exists(tmpFile)
            if (!res) {
                throw new Error(`Expected reverted renamed file to exist: "${tmpFile}"`)
            }
        })
    } finally {
        await fs.delete(tmpFolder, { recursive: true, force: true })
    }

    async function withFailCtx<T>(ctx: string, fn: () => Promise<T>): Promise<T> {
        try {
            return await fn()
        } catch (e) {
            if (!(e instanceof Error)) {
                throw e
            }
            throw FileSystemStabilityException.chain(e, `context: "${ctx}"`, { code: FileSystemStabilityExceptionId })
        }
    }
}

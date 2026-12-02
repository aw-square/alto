import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Context } from 'cordis'
import type { DynamicToolCall, HarnessPlugin, TurnDraft } from '../../src/server/plugin-api.js'
import { isRecord, type JsonValue, type LocalProject, type PermissionMode, type ThreadSummary } from '../../src/shared/protocol.js'
import { isAgentChatId } from './agent-chats-api.js'
import { requireAgentChats } from './agent-chats-access.js'
import type { ProcessRunnerService } from './process-runner-api.js'
import type {} from './work-contexts-api.js'
import type {} from './workspace-commands-api.js'
import {
  WORKING_DIRECTORY_OPEN_FINDER,
  WORKING_DIRECTORY_OPEN_PANE,
  WORKING_DIRECTORY_PICK,
  WORKING_DIRECTORY_SET,
  WORKING_DIRECTORY_STATE,
  WORKING_DIRECTORY_VALIDATE,
  effectiveLocalWorkingDirectory,
  type WorkingDirectoryOverride,
  type WorkingDirectorySnapshot,
} from './working-directory-api.js'

const MAX_RECENT_DIRECTORIES = 12

interface WorkingDirectoryFile {
  version: 1
  threadDirectories: Record<string, WorkingDirectoryOverride>
  recentDirectories: string[]
}

function filePath(projectRoot: string): string {
  return path.join(projectRoot, '.codex-cordis', 'working-directories.json')
}

export function parseWorkingDirectoryFile(value: unknown): WorkingDirectoryFile {
  if (!isRecord(value) || value.version !== 1) {
    return { version: 1, threadDirectories: {}, recentDirectories: [] }
  }
  const threadDirectories: Record<string, WorkingDirectoryOverride> = {}
  if (isRecord(value.threadDirectories)) {
    for (const [threadId, entry] of Object.entries(value.threadDirectories)) {
      if (
        isRecord(entry)
        && typeof entry.directory === 'string'
        && path.isAbsolute(entry.directory)
        && typeof entry.updatedAt === 'string'
      ) {
        threadDirectories[threadId] = {
          directory: path.resolve(entry.directory),
          updatedAt: entry.updatedAt,
        }
      }
    }
  }
  const recentDirectories = Array.isArray(value.recentDirectories)
    ? [...new Set(
        value.recentDirectories
          .filter((item): item is string => typeof item === 'string' && path.isAbsolute(item))
          .map((item) => path.resolve(item)),
      )].slice(0, MAX_RECENT_DIRECTORIES)
    : []
  return { version: 1, threadDirectories, recentDirectories }
}

async function readStore(file: string): Promise<WorkingDirectoryFile> {
  try {
    return parseWorkingDirectoryFile(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      return { version: 1, threadDirectories: {}, recentDirectories: [] }
    }
    throw error
  }
}

async function writeStore(file: string, document: WorkingDirectoryFile): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

export function expandHomePath(rawPath: string, homeDir = os.homedir()): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2))
  }
  return trimmed
}

export async function resolveLocalDirectory(
  rawPath: unknown,
  homeDir = os.homedir(),
): Promise<string> {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('Enter a folder path.')
  }
  if (rawPath.includes('\0')) {
    throw new Error('Folder path contains an invalid character.')
  }
  const expanded = expandHomePath(rawPath, homeDir)
  if (!path.isAbsolute(expanded)) {
    throw new Error('Enter an absolute path (for example /Users/you/project or ~/project).')
  }
  const resolved = path.resolve(expanded)
  let info
  try {
    info = await stat(resolved)
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      throw new Error(`Folder does not exist: ${resolved}`)
    }
    throw new Error(`Could not inspect folder ${resolved}.`, { cause: error })
  }
  if (!info.isDirectory()) {
    throw new Error(`Path is not a folder: ${resolved}`)
  }
  return resolved
}

function pathContains(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function projectForDirectory(projects: readonly LocalProject[], directory: string): LocalProject | undefined {
  let best: { project: LocalProject; rootLength: number } | undefined
  for (const project of projects) {
    for (const root of project.roots) {
      if (!pathContains(root, directory)) continue
      const length = path.resolve(root).length
      if (!best || length > best.rootLength) best = { project, rootLength: length }
    }
  }
  return best?.project
}

function permissionMode(value: unknown): PermissionMode {
  return value === 'full' || value === 'auto' ? value : 'ask'
}

function requireFullAccess(ctx: Context, call: DynamicToolCall): PermissionMode {
  const mode = ctx.codex.permissionModeForTurn(call.threadId, call.turnId) ?? call.permissionMode
  if (mode !== 'full') {
    throw new Error(
      'Changing the working directory requires a turn that started with Full access. '
      + `This turn started with ${mode ?? 'an unverified permission mode'}.`,
    )
  }
  return mode
}

function asJson(value: unknown): JsonValue {
  return value as JsonValue
}

function isUserCanceledAppleScript(error: unknown): boolean {
  const parts: string[] = []
  if (error instanceof Error) parts.push(error.message)
  if (isRecord(error)) {
    if (typeof error.stderr === 'string') parts.push(error.stderr)
    if (typeof error.stdout === 'string') parts.push(error.stdout)
  }
  const text = parts.join('\n')
  return text.includes('(-128)') || /user cancel/iu.test(text)
}

export async function pickLocalDirectoryMac(
  initialDirectory: string | undefined,
  runner: Pick<ProcessRunnerService, 'execFile'>,
  signal: AbortSignal,
): Promise<{ directory: string } | { cancelled: true }> {
  if (process.platform !== 'darwin') {
    throw new Error('Native folder picker is only supported on macOS. Type a folder path directly instead.')
  }
  let validInitial: string | undefined
  if (initialDirectory) {
    const candidate = await resolveLocalDirectory(initialDirectory).catch(() => undefined)
    if (candidate) validInitial = candidate
  }
  signal.throwIfAborted()
  const args = validInitial
    ? [
        '-e',
        'on run argv\n  activate\n  POSIX path of (choose folder with prompt "Choose local working directory" default location (POSIX file (item 1 of argv)))\nend run',
        '--',
        validInitial,
      ]
    : ['-e', 'activate\nPOSIX path of (choose folder with prompt "Choose local working directory")']
  try {
    const { stdout } = await runner.execFile('osascript', args, { timeout: 300_000, signal })
    const picked = stdout.trim()
    if (!picked) return { cancelled: true }
    return { directory: path.resolve(picked) }
  } catch (error) {
    if (signal.aborted) throw error
    if (isUserCanceledAppleScript(error)) return { cancelled: true }
    throw new Error('Could not open the folder picker.', { cause: error })
  }
}

export async function openLocalDirectoryFinder(
  rawPath: unknown,
  runner: Pick<ProcessRunnerService, 'execFile'>,
  signal: AbortSignal,
): Promise<{ directory: string }> {
  const directory = await resolveLocalDirectory(rawPath)
  if (process.platform !== 'darwin') {
    throw new Error('Opening a folder in Finder is only supported on macOS.')
  }
  signal.throwIfAborted()
  try {
    await runner.execFile('open', [directory], { timeout: 15_000, signal })
  } catch (error) {
    if (signal.aborted) throw error
    throw new Error('Could not open this folder in Finder.', { cause: error })
  }
  return { directory }
}

export function workingDirectoryContext(directory: string): string {
  return `Alto local working directory: ${JSON.stringify(directory)}.
Use this directory for file reads, edits, commands, tests, and git operations in this turn.`
}

export class WorkingDirectoryStore {
  private readonly file: string
  private threadDirectories: Record<string, WorkingDirectoryOverride> = {}
  private recentDirectories: string[] = []
  private revision = 0
  private active = true
  private state: ReturnType<Context['clientExtensions']['registerState']> | undefined

  constructor(private readonly ctx: Context) {
    this.file = filePath(ctx.program.projectRoot)
  }

  async start(owner: Context): Promise<void> {
    owner.effect(() => () => {
      this.active = false
    }, 'workingDirectory.lifecycle')
    const loaded = await readStore(this.file)
    if (!this.active) return
    this.threadDirectories = loaded.threadDirectories
    this.recentDirectories = loaded.recentDirectories
    this.state = this.ctx.clientExtensions.registerState(owner, WORKING_DIRECTORY_STATE, asJson(this.snapshot()))
  }

  snapshot(): WorkingDirectorySnapshot {
    return {
      version: 1,
      revision: this.revision,
      threadDirectories: structuredClone(this.threadDirectories),
      recentDirectories: [...this.recentDirectories],
      canBrowse: process.platform === 'darwin',
    }
  }

  directoryForThread(threadId: string): WorkingDirectoryOverride | undefined {
    return this.threadDirectories[threadId]
  }

  async recordRecent(directory: string): Promise<void> {
    const resolved = path.resolve(directory)
    const next = [resolved, ...this.recentDirectories.filter((entry) => entry !== resolved)].slice(0, MAX_RECENT_DIRECTORIES)
    if (JSON.stringify(next) === JSON.stringify(this.recentDirectories)) return
    this.recentDirectories = next
    await this.commit()
  }

  async setThreadDirectory(threadId: string, directory: string | undefined): Promise<void> {
    const id = threadId.trim()
    if (!id || id.length > 200) throw new Error('threadId is invalid')
    if (!directory) {
      delete this.threadDirectories[id]
    } else {
      const resolved = path.resolve(directory)
      this.threadDirectories[id] = {
        directory: resolved,
        updatedAt: new Date().toISOString(),
      }
      this.recentDirectories = [
        resolved,
        ...this.recentDirectories.filter((entry) => entry !== resolved),
      ].slice(0, MAX_RECENT_DIRECTORIES)
    }
    await this.commit()
  }

  private async commit(): Promise<void> {
    await writeStore(this.file, {
      version: 1,
      threadDirectories: this.threadDirectories,
      recentDirectories: this.recentDirectories,
    })
    if (!this.active) return
    this.revision += 1
    this.state?.update(asJson(this.snapshot()))
  }
}

const workingDirectory: HarnessPlugin = async (ctx) => {
  const store = new WorkingDirectoryStore(ctx)
  await store.start(ctx)
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'workingDirectory.abort')

  const exactLocalCheckout = (directory: string) => (
    ctx.workContexts.snapshot().workstreams
      .flatMap((stream) => stream.checkouts)
      .find((checkout) => checkout.kind === 'local' && path.resolve(checkout.location) === directory)
  )

  const setCodexThreadDirectory = async (threadId: string, directory: string) => {
    const checkout = exactLocalCheckout(directory)
    if (checkout) {
      await ctx.workContexts.setThreadTarget(threadId, checkout)
      await store.setThreadDirectory(threadId, undefined)
      await store.recordRecent(directory)
      return { threadId, directory, checkoutId: checkout.id }
    }
    if (ctx.workContexts.targetForThread(threadId)) {
      await ctx.workContexts.setThreadTarget(threadId, undefined)
    }
    await store.setThreadDirectory(threadId, directory)
    return { threadId, directory }
  }

  const openChatPaneInDirectory = async (options: {
    directory: string
    anchorThreadId?: string
    anchor?: { workspaceId: string; paneId: string }
    providerId?: string
    mode?: PermissionMode
    direction: 'horizontal' | 'vertical'
  }) => {
    const { directory, anchorThreadId, anchor, direction } = options
    await store.recordRecent(directory)
    const project = projectForDirectory(ctx.projects.snapshot().projects, directory)
    const checkout = exactLocalCheckout(directory)
    const folderLabel = path.basename(directory) || directory

    let thread: ThreadSummary
    const useAcp = Boolean(
      (anchorThreadId && isAgentChatId(anchorThreadId))
      || (options.providerId && options.providerId !== 'codex'),
    )

    if (useAcp) {
      const chats = requireAgentChats(ctx)
      let providerId = options.providerId
      let mode = options.mode
      if (anchorThreadId && isAgentChatId(anchorThreadId)) {
        const parent = await chats.open(anchorThreadId)
        providerId ??= parent.summary.providerId
        mode ??= parent.permissionMode
      }
      if (!providerId || providerId === 'codex') {
        throw new Error('Could not determine the agent provider for the new pane.')
      }
      const chat = await chats.create(providerId, directory, mode ?? 'ask')
      thread = {
        ...chat.summary,
        ...(project ? { projectId: project.id } : {}),
      }
    } else {
      const mode = options.mode ?? 'full'
      const response = await ctx.codex.startThread({ workspace: directory, permissionMode: mode })
      const id = response.thread?.id
      if (!id) throw new Error('Codex did not create a chat for the selected folder.')
      const timestamp = Math.floor(Date.now() / 1_000)
      thread = {
        id,
        title: folderLabel,
        preview: `Working in ${folderLabel}`,
        cwd: directory,
        createdAt: timestamp,
        updatedAt: timestamp,
        recencyAt: timestamp,
        ...(project ? { projectId: project.id } : {}),
      }
    }

    if (checkout) {
      await ctx.workContexts.setThreadTarget(thread.id, checkout)
    }
    const pane = await ctx.workspaceCommands.openPane({
      ...(anchorThreadId ? { anchorThreadId } : {}),
      ...(anchor ? { anchor } : {}),
      direction,
      kind: 'chat',
      thread,
      workspace: directory,
      ...(project ? { projectId: project.id } : {}),
    })
    return { threadId: thread.id, directory, pane }
  }

  ctx.clientExtensions.registerMethod(ctx, WORKING_DIRECTORY_VALIDATE, async (payload) => {
    if (!isRecord(payload)) throw new Error('path is required')
    const directory = await resolveLocalDirectory(payload.path)
    if (payload.recordRecent !== false) await store.recordRecent(directory)
    const project = projectForDirectory(ctx.projects.snapshot().projects, directory)
    const checkout = exactLocalCheckout(directory)
    return asJson({
      directory,
      ...(project ? { projectId: project.id } : {}),
      ...(checkout ? { checkoutId: checkout.id } : {}),
    })
  })

  ctx.clientExtensions.registerMethod(ctx, WORKING_DIRECTORY_PICK, async (payload) => {
    const initialDirectory = isRecord(payload) && typeof payload.initialDirectory === 'string'
      ? payload.initialDirectory
      : undefined
    return asJson(await pickLocalDirectoryMac(initialDirectory, ctx.processRunner, lifetime.signal))
  })

  ctx.clientExtensions.registerMethod(ctx, WORKING_DIRECTORY_SET, async (payload) => {
    if (!isRecord(payload) || typeof payload.threadId !== 'string' || !payload.threadId.trim()) {
      throw new Error('threadId and path are required')
    }
    const threadId = payload.threadId.trim()
    if (isAgentChatId(threadId)) {
      throw new Error('Active ACP chats stay in their starting folder. Open a new pane or start a new chat in that folder.')
    }
    const directory = await resolveLocalDirectory(payload.path)
    return asJson(await setCodexThreadDirectory(threadId, directory))
  })

  ctx.clientExtensions.registerMethod(ctx, WORKING_DIRECTORY_OPEN_PANE, async (payload) => {
    if (!isRecord(payload)) throw new Error('path is required')
    const directory = await resolveLocalDirectory(payload.path)
    const anchorThreadId = typeof payload.anchorThreadId === 'string' && payload.anchorThreadId.trim()
      ? payload.anchorThreadId.trim()
      : undefined
    const anchor = isRecord(payload.anchor)
      && typeof payload.anchor.workspaceId === 'string'
      && typeof payload.anchor.paneId === 'string'
      ? { workspaceId: payload.anchor.workspaceId, paneId: payload.anchor.paneId }
      : undefined
    const providerId = typeof payload.providerId === 'string' && payload.providerId.trim()
      ? payload.providerId.trim()
      : undefined
    const mode = payload.permissionMode !== undefined ? permissionMode(payload.permissionMode) : undefined
    const direction = payload.direction === 'vertical' ? 'vertical' : 'horizontal'
    return asJson(await openChatPaneInDirectory({
      directory,
      ...(anchorThreadId ? { anchorThreadId } : {}),
      ...(anchor ? { anchor } : {}),
      ...(providerId ? { providerId } : {}),
      ...(mode ? { mode } : {}),
      direction,
    }))
  })

  ctx.clientExtensions.registerMethod(ctx, WORKING_DIRECTORY_OPEN_FINDER, async (payload) => {
    if (!isRecord(payload)) throw new Error('path is required')
    return asJson(await openLocalDirectoryFinder(payload.path, ctx.processRunner, lifetime.signal))
  })

  ctx.on('codex/turn/prepare', async (_draft: TurnDraft, next) => {
    const prepared = await next()
    const override = store.directoryForThread(prepared.threadId)
    if (!override) return prepared
    const target = ctx.workContexts.targetForThread(prepared.threadId)
    if (target) {
      const targetTime = Date.parse(target.updatedAt)
      const overrideTime = Date.parse(override.updatedAt)
      if (Number.isFinite(targetTime) && (!Number.isFinite(overrideTime) || targetTime >= overrideTime)) {
        return prepared
      }
    }
    return {
      ...prepared,
      cwd: override.directory,
      additionalContext: {
        ...prepared.additionalContext,
        alto_working_directory: {
          kind: 'application',
          value: workingDirectoryContext(override.directory),
        },
      },
    }
  })

  ctx.tools.register(ctx, {
    namespace: 'work',
    name: 'cwd',
    description: 'Inspect the invoking chat’s current local working directory and whether it can be changed in place or requires opening a new pane.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  }, async (call) => {
    const acp = isAgentChatId(call.threadId)
    let sessionWorkspace = ''
    let remote = false
    if (acp) {
      const chat = await requireAgentChats(ctx).open(call.threadId)
      sessionWorkspace = chat.summary.cwd
      remote = Boolean(chat.remote)
    } else {
      const summary = await ctx.codex.threadSummary(call.threadId)
      sessionWorkspace = summary?.cwd ?? ''
    }
    const override = store.directoryForThread(call.threadId)
    const workTarget = ctx.workContexts.targetForThread(call.threadId)
    const directory = effectiveLocalWorkingDirectory({
      sessionWorkspace,
      ...(remote ? { remoteLocation: 'remote' } : {}),
      ...(override ? { override } : {}),
      ...(workTarget ? { workTarget } : {}),
    })
    return {
      threadId: call.threadId,
      directory: directory ?? null,
      remote,
      canChangeInPlace: !acp && !remote,
    }
  })

  ctx.tools.register(ctx, {
    namespace: 'work',
    name: 'set_cwd',
    description: 'Change the local working directory for this chat, or open a new chat pane in that folder (open: "right" or "below"). Active ACP chats require opening a new pane. Supports ~ home expansion. Requires Full access.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Absolute local folder path (or ~/... relative to home).' },
        open: {
          type: 'string',
          enum: ['current', 'right', 'below'],
          default: 'current',
          description: 'Change this chat in place (Codex) or open a new chat pane beside/below it.',
        },
      },
      additionalProperties: false,
    },
  }, async (call) => {
    const mode = requireFullAccess(ctx, call)
    const args = isRecord(call.arguments) ? call.arguments : {}
    const directory = await resolveLocalDirectory(args.path)
    const placement = args.open === 'right' || args.open === 'below' ? args.open : 'current'
    if (placement === 'current') {
      if (isAgentChatId(call.threadId)) {
        throw new Error('Active ACP chats stay in their starting folder. Pass open: "right" or "below" to open a new pane in that folder.')
      }
      return setCodexThreadDirectory(call.threadId, directory)
    }
    return openChatPaneInDirectory({
      directory,
      anchorThreadId: call.threadId,
      mode,
      direction: placement === 'below' ? 'vertical' : 'horizontal',
    })
  })
}

workingDirectory.inject = [
  'clientExtensions',
  'codex',
  'program',
  'projects',
  'processRunner',
  'tools',
  'turnProgram',
  'workContexts',
  'workspaceCommands',
]

export default workingDirectory

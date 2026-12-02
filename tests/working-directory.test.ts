import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  compactDirectoryPath,
  effectiveLocalWorkingDirectory,
  folderDisplayName,
  parseWorkingDirectorySnapshot,
  sameDirectoryPath,
  WORKING_DIRECTORY_OPEN_PANE,
  WORKING_DIRECTORY_SET,
  WORKING_DIRECTORY_STATE,
  WORKING_DIRECTORY_VALIDATE,
} from '../program/plugins/working-directory-api.js'
import workingDirectory, {
  expandHomePath,
  openLocalDirectoryFinder,
  parseWorkingDirectoryFile,
  pickLocalDirectoryMac,
  resolveLocalDirectory,
} from '../program/plugins/working-directory.js'
import type { WorkCheckout, WorkTarget } from '../program/plugins/work-contexts-api.js'

describe('working directory helpers', () => {
  it('formats folder names, compact paths, and equality cleanly', () => {
    expect(folderDisplayName('/Users/test/Development/alto')).toBe('alto')
    expect(folderDisplayName('/Users/test/Development/alto/')).toBe('alto')
    expect(folderDisplayName('/')).toBe('/')
    expect(folderDisplayName('')).toBe('No folder')
    expect(compactDirectoryPath('/Users/test/Development/alto')).toBe('…/test/Development/alto')
    expect(compactDirectoryPath('/tmp/work')).toBe('/tmp/work')
    expect(sameDirectoryPath('/Users/test/alto/', '/Users/test/alto')).toBe(true)
    expect(sameDirectoryPath('/Users/test/alto', '/Users/test/other')).toBe(false)
  })

  it('expands ~ and resolves local directories with validation', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'alto-wd-resolve-'))
    try {
      const sub = path.join(root, 'nested')
      const file = path.join(root, 'note.txt')
      await mkdir(sub)
      await writeFile(file, 'hello', 'utf8')

      expect(expandHomePath('~', root)).toBe(root)
      expect(expandHomePath('~/nested', root)).toBe(sub)
      await expect(resolveLocalDirectory('~/nested', root)).resolves.toBe(sub)
      await expect(resolveLocalDirectory(`${sub}/`, root)).resolves.toBe(sub)
      await expect(resolveLocalDirectory('relative/path', root)).rejects.toThrow(/absolute path/i)
      await expect(resolveLocalDirectory('', root)).rejects.toThrow(/Enter a folder path/i)
      await expect(resolveLocalDirectory('/tmp/\0bad', root)).rejects.toThrow(/invalid character/i)
      await expect(resolveLocalDirectory(path.join(root, 'missing'), root)).rejects.toThrow(/does not exist/i)
      await expect(resolveLocalDirectory(file, root)).rejects.toThrow(/not a folder/i)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reconciles custom overrides against work-context targets by recency', () => {
    const localTarget: WorkTarget = {
      id: 'local-1',
      checkoutId: 'local-1',
      kind: 'local',
      projectId: 'p1',
      branch: 'main',
      label: 'alto',
      location: '/work/alto',
      updatedAt: '2026-12-03T01:00:00.000Z',
    }
    const olderOverride = { directory: '/work/custom', updatedAt: '2026-12-03T00:30:00.000Z' }
    const newerOverride = { directory: '/work/custom', updatedAt: '2026-12-03T02:00:00.000Z' }

    expect(effectiveLocalWorkingDirectory({
      sessionWorkspace: '/work/scratch',
      workTarget: localTarget,
      override: olderOverride,
    })).toBe('/work/alto')

    expect(effectiveLocalWorkingDirectory({
      sessionWorkspace: '/work/scratch',
      workTarget: localTarget,
      override: newerOverride,
    })).toBe('/work/custom')

    expect(effectiveLocalWorkingDirectory({
      sessionWorkspace: '/work/scratch',
      remoteLocation: 'Blox',
      override: newerOverride,
    })).toBeUndefined()

    expect(effectiveLocalWorkingDirectory({
      sessionWorkspace: '/work/scratch',
    })).toBe('/work/scratch')
  })

  it('parses persisted files and snapshots defensively', () => {
    expect(parseWorkingDirectoryFile({ version: 2 })).toEqual({
      version: 1,
      threadDirectories: {},
      recentDirectories: [],
    })
    expect(parseWorkingDirectorySnapshot({
      version: 1,
      revision: 3,
      threadDirectories: {
        t1: { directory: '/tmp/a', updatedAt: '2026-12-03T00:00:00.000Z' },
        bad: { directory: '' },
      },
      recentDirectories: ['/tmp/a', ''],
      canBrowse: true,
    })).toEqual({
      version: 1,
      revision: 3,
      threadDirectories: {
        t1: { directory: '/tmp/a', updatedAt: '2026-12-03T00:00:00.000Z' },
      },
      recentDirectories: ['/tmp/a'],
      canBrowse: true,
    })
  })
})

describe('macOS folder picker and Finder actions', () => {
  const roots: string[] = []
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it.skipIf(process.platform !== 'darwin')('passes initial directory safely and handles cancel', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'alto-wd-pick-'))
    roots.push(root)
    const picked = path.join(root, 'selected folder')
    await mkdir(picked)
    const execFile = vi.fn()
      .mockResolvedValueOnce({ stdout: `${picked}/\n`, stderr: '' })
      .mockRejectedValueOnce(Object.assign(new Error('osascript failed'), { stderr: 'User canceled. (-128)' }))
    const controller = new AbortController()

    await expect(pickLocalDirectoryMac(root, { execFile }, controller.signal))
      .resolves.toEqual({ directory: picked })
    expect(execFile.mock.calls[0]?.[0]).toBe('osascript')
    expect(execFile.mock.calls[0]?.[1]).toContain(root)

    await expect(pickLocalDirectoryMac(root, { execFile }, controller.signal))
      .resolves.toEqual({ cancelled: true })
  })

  it.skipIf(process.platform !== 'darwin')('opens valid directories in Finder and rejects missing ones', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'alto-wd-finder-'))
    roots.push(root)
    const execFile = vi.fn().mockResolvedValue({ stdout: '', stderr: '' })
    const controller = new AbortController()

    await expect(openLocalDirectoryFinder(root, { execFile }, controller.signal))
      .resolves.toEqual({ directory: root })
    expect(execFile).toHaveBeenCalledWith('open', [root], { timeout: 15_000, signal: controller.signal })
    await expect(openLocalDirectoryFinder(path.join(root, 'missing'), { execFile }, controller.signal))
      .rejects.toThrow(/does not exist/i)
  })
})

describe('working directory server plugin', () => {
  const roots: string[] = []
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function harness() {
    const root = await mkdtemp(path.join(tmpdir(), 'alto-wd-plugin-'))
    roots.push(root)
    const repoDir = path.join(root, 'repo')
    const customDir = path.join(root, 'custom')
    await mkdir(repoDir)
    await mkdir(customDir)

    const methods = new Map<string, (payload: unknown) => Promise<unknown>>()
    const states = new Map<string, unknown>()
    const tools = new Map<string, (call: unknown) => Promise<unknown>>()
    const threadTargets = new Map<string, WorkTarget>()
    const localCheckout: WorkCheckout = {
      id: 'local-repo',
      kind: 'local',
      projectId: 'proj-repo',
      branch: 'main',
      label: 'repo',
      location: repoDir,
      primary: true,
    }
    const openPane = vi.fn().mockResolvedValue({ workspaceId: 'ws-1', paneId: 'pane-2' })
    const createdAcpChats: Array<{ providerId: string; cwd: string; mode: string }> = []

    const ctx = new Context()
    ctx.provide('program', { projectRoot: root })
    ctx.provide('projects', {
      snapshot: () => ({
        projects: [{ id: 'proj-repo', name: 'Repo', primaryRoot: repoDir, roots: [repoDir] }],
      }),
    })
    ctx.provide('processRunner', { execFile: vi.fn() })
    ctx.provide('turnProgram', {})
    ctx.provide('clientExtensions', {
      registerState: (_owner: Context, name: string, initial: unknown) => {
        states.set(name, initial)
        return { update: (next: unknown) => states.set(name, next), dispose: async () => undefined }
      },
      registerMethod: (_owner: Context, name: string, handler: (payload: unknown) => Promise<unknown>) => {
        methods.set(name, handler)
        return { dispose: async () => undefined }
      },
    })
    ctx.provide('workContexts', {
      snapshot: () => ({
        version: 1,
        revision: 1,
        workstreams: [{ id: 'ws', projectId: 'proj-repo', name: 'main', branch: 'main', checkouts: [localCheckout] }],
        providers: [],
        threadTargets: Object.fromEntries(threadTargets),
        updatedAt: new Date().toISOString(),
      }),
      targetForThread: (threadId: string) => threadTargets.get(threadId),
      setThreadTarget: async (threadId: string, checkout: WorkCheckout | undefined) => {
        if (!checkout) threadTargets.delete(threadId)
        else threadTargets.set(threadId, { ...checkout, checkoutId: checkout.id, updatedAt: new Date().toISOString() })
      },
    })
    ctx.provide('workspaceCommands', { openPane })
    ctx.provide('codex', {
      permissionModeForTurn: () => 'full',
      threadSummary: async (id: string) => ({ id, title: 'Codex chat', preview: '', cwd: repoDir, createdAt: 0, updatedAt: 0 }),
      startThread: async ({ workspace }: { workspace: string }) => ({ thread: { id: `codex-new-${path.basename(workspace)}` } }),
    })
    ctx.provide('agentChats', {
      open: async (id: string) => ({
        summary: { id, providerId: 'claude', providerSessionId: 's1', cwd: repoDir, title: 'ACP chat', preview: '', createdAt: 0, updatedAt: 0 },
        permissionMode: 'full',
      }),
      create: async (providerId: string, cwd: string, mode: string) => {
        createdAcpChats.push({ providerId, cwd, mode })
        return {
          summary: { id: 'acp-new-1', providerId, providerSessionId: 's2', cwd, title: 'New Claude chat', preview: '', createdAt: 0, updatedAt: 0 },
          permissionMode: mode,
        }
      },
    })
    ctx.provide('tools', {
      register: (_owner: Context, descriptor: { namespace?: string; name: string }, handler: (call: unknown) => Promise<unknown>) => {
        const key = descriptor.namespace ? `${descriptor.namespace}/${descriptor.name}` : descriptor.name
        tools.set(key, handler)
        return { dispose: async () => undefined }
      },
    })

    const fork = await ctx.plugin(workingDirectory)
    return { ctx, fork, root, repoDir, customDir, methods, states, tools, threadTargets, openPane, createdAcpChats }
  }

  it('validates paths, switches Codex cwd, updates codex/turn/prepare, and opens panes for ACP', async () => {
    const h = await harness()
    try {
      const validate = h.methods.get(WORKING_DIRECTORY_VALIDATE)!
      const setDir = h.methods.get(WORKING_DIRECTORY_SET)!
      const openPaneMethod = h.methods.get(WORKING_DIRECTORY_OPEN_PANE)!

      // Validate records recent directory
      await expect(validate({ path: h.customDir })).resolves.toEqual({ directory: h.customDir })
      const stateAfterValidate = parseWorkingDirectorySnapshot(h.states.get(WORKING_DIRECTORY_STATE))
      expect(stateAfterValidate.recentDirectories).toContain(h.customDir)

      // Set custom folder on Codex thread
      await expect(setDir({ threadId: 'codex-1', path: h.customDir })).resolves.toEqual({
        threadId: 'codex-1',
        directory: h.customDir,
      })

      // Turn preparation applies custom cwd override
      const prepared = await h.ctx.waterfall('codex/turn/prepare', {
        threadId: 'codex-1',
        cwd: h.repoDir,
        input: [],
      }, async () => ({ threadId: 'codex-1', cwd: h.repoDir, input: [] }))
      expect(prepared.cwd).toBe(h.customDir)
      expect(prepared.additionalContext?.alto_working_directory?.value).toContain(h.customDir)

      // Setting a registered checkout root syncs with workContexts and clears custom override
      await expect(setDir({ threadId: 'codex-1', path: h.repoDir })).resolves.toEqual({
        threadId: 'codex-1',
        directory: h.repoDir,
        checkoutId: 'local-repo',
      })
      expect(h.threadTargets.get('codex-1')?.location).toBe(h.repoDir)

      // Active ACP chat rejects in-place switch
      const acpId = 'acp-11111111-1111-4111-8111-111111111111'
      await expect(setDir({ threadId: acpId, path: h.customDir })).rejects.toThrow(/Active ACP chats/i)

      // Opening a new pane for an ACP chat inherits provider and opens split pane
      await expect(openPaneMethod({
        anchorThreadId: acpId,
        anchor: { workspaceId: 'ws-1', paneId: 'pane-1' },
        path: h.customDir,
      })).resolves.toMatchObject({ threadId: 'acp-new-1', directory: h.customDir })
      expect(h.createdAcpChats).toEqual([{ providerId: 'claude', cwd: h.customDir, mode: 'full' }])
      expect(h.openPane).toHaveBeenCalledTimes(1)

      // work/cwd and work/set_cwd tools
      const cwdTool = h.tools.get('work/cwd')!
      const setCwdTool = h.tools.get('work/set_cwd')!
      await expect(cwdTool({ threadId: acpId, turnId: 't1', arguments: {} })).resolves.toEqual({
        threadId: acpId,
        directory: h.repoDir,
        remote: false,
        canChangeInPlace: false,
      })
      await expect(setCwdTool({ threadId: acpId, turnId: 't1', arguments: { path: h.customDir } }))
        .rejects.toThrow(/open: "right" or "below"/i)
      await expect(setCwdTool({ threadId: 'codex-1', turnId: 't1', arguments: { path: h.customDir } }))
        .resolves.toEqual({ threadId: 'codex-1', directory: h.customDir })
    } finally {
      await h.fork.dispose()
    }
  })
})

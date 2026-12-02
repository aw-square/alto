import { isRecord } from '../../src/shared/protocol.js'
import type { WorkTarget } from './work-contexts-api.js'

export const WORKING_DIRECTORY_STATE = 'working-directory.state'
export const WORKING_DIRECTORY_VALIDATE = 'working-directory.validate'
export const WORKING_DIRECTORY_PICK = 'working-directory.pick'
export const WORKING_DIRECTORY_SET = 'working-directory.set'
export const WORKING_DIRECTORY_OPEN_PANE = 'working-directory.open-pane'
export const WORKING_DIRECTORY_OPEN_FINDER = 'working-directory.open-finder'

export interface WorkingDirectoryOverride {
  directory: string
  updatedAt: string
}

export interface WorkingDirectorySnapshot {
  version: 1
  revision: number
  threadDirectories: Record<string, WorkingDirectoryOverride>
  recentDirectories: string[]
  canBrowse: boolean
}

export const EMPTY_WORKING_DIRECTORY_SNAPSHOT: WorkingDirectorySnapshot = {
  version: 1,
  revision: 0,
  threadDirectories: {},
  recentDirectories: [],
  canBrowse: false,
}

export function parseWorkingDirectorySnapshot(value: unknown): WorkingDirectorySnapshot {
  if (
    !isRecord(value)
    || value.version !== 1
    || typeof value.revision !== 'number'
    || !isRecord(value.threadDirectories)
    || !Array.isArray(value.recentDirectories)
  ) return EMPTY_WORKING_DIRECTORY_SNAPSHOT

  const threadDirectories: Record<string, WorkingDirectoryOverride> = {}
  for (const [threadId, entry] of Object.entries(value.threadDirectories)) {
    if (
      isRecord(entry)
      && typeof entry.directory === 'string'
      && entry.directory.trim()
      && typeof entry.updatedAt === 'string'
    ) {
      threadDirectories[threadId] = {
        directory: entry.directory,
        updatedAt: entry.updatedAt,
      }
    }
  }

  const recentDirectories = value.recentDirectories.filter(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  )

  return {
    version: 1,
    revision: value.revision,
    threadDirectories,
    recentDirectories,
    canBrowse: value.canBrowse === true,
  }
}

export function normalizeDisplayPath(value: string): string {
  const unified = value.trim().replaceAll('\\', '/')
  if (unified === '/') return '/'
  return unified.replace(/\/+$/u, '')
}

export function sameDirectoryPath(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  return normalizeDisplayPath(left) === normalizeDisplayPath(right)
}

export function folderDisplayName(directory: string): string {
  const normalized = normalizeDisplayPath(directory)
  if (!normalized) return 'No folder'
  if (normalized === '/') return '/'
  return normalized.split('/').filter(Boolean).at(-1) ?? normalized
}

export function compactDirectoryPath(directory: string): string {
  const normalized = normalizeDisplayPath(directory)
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 3) return normalized
  return `…/${parts.slice(-3).join('/')}`
}

/**
 * Resolves the active local working directory for a chat pane, reconciling a
 * custom working-directory override against a work-contexts checkout target by
 * recency so whichever action the user performed last wins.
 */
export function effectiveLocalWorkingDirectory(options: {
  sessionWorkspace: string
  remoteLocation?: string
  override?: WorkingDirectoryOverride
  workTarget?: WorkTarget
}): string | undefined {
  if (options.remoteLocation) return undefined
  const { override, workTarget, sessionWorkspace } = options
  const overrideTime = override ? Date.parse(override.updatedAt) : Number.NaN
  const targetTime = workTarget ? Date.parse(workTarget.updatedAt) : Number.NaN

  if (workTarget && (!override || (Number.isFinite(targetTime) && (!Number.isFinite(overrideTime) || targetTime >= overrideTime)))) {
    return workTarget.kind === 'local' ? workTarget.location : undefined
  }
  if (override) return override.directory
  return sessionWorkspace || undefined
}

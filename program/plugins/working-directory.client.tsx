import {
  Check,
  Copy,
  Folder,
  FolderOpen,
  FolderSearch,
  LoaderCircle,
  PanelRight,
  RotateCcw,
} from 'lucide-react'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import type { BrowserPlugin, ClientHostService } from '../../src/client/plugin-api.js'
import { isRecord, type LocalProject, type PermissionMode } from '../../src/shared/protocol.js'
import { isAgentChatId } from './agent-chats-api.js'
import type { ClientSessionService, ClientSessionSnapshot } from './session-api.js'
import type { ClientWorkContextsService } from './work-contexts-client-api.js'
import type { WorkspacePaneAddonProps } from './workspace-layout-api.js'
import { uiStyles } from './ui/appearance.js'
import { useStoreSelector } from './ui/store-selector.js'
import {
  WORKING_DIRECTORY_OPEN_FINDER,
  WORKING_DIRECTORY_OPEN_PANE,
  WORKING_DIRECTORY_PICK,
  WORKING_DIRECTORY_SET,
  WORKING_DIRECTORY_STATE,
  WORKING_DIRECTORY_VALIDATE,
  compactDirectoryPath,
  effectiveLocalWorkingDirectory,
  folderDisplayName,
  parseWorkingDirectorySnapshot,
  sameDirectoryPath,
  type WorkingDirectorySnapshot,
} from './working-directory-api.js'
import styles from './working-directory.css'

interface WorkingDirectorySessionState {
  threadId?: string
  workspace: string
  providerId?: string
  providerLabel?: string
  permissionMode: PermissionMode
  remoteLocation?: string
  projects: LocalProject[]
  turnRunning: boolean
  connected: boolean
}

function selectSessionState(state: ClientSessionSnapshot): WorkingDirectorySessionState {
  const provider = state.providers?.find((candidate) => candidate.id === (state.providerId ?? 'codex'))
  return {
    ...(state.threadId ? { threadId: state.threadId } : {}),
    workspace: state.session.workspace,
    ...(state.providerId ? { providerId: state.providerId } : {}),
    ...(provider?.label ? { providerLabel: provider.label } : {}),
    permissionMode: state.session.permissionMode,
    ...(state.remoteLocation ? { remoteLocation: state.remoteLocation } : {}),
    projects: state.projects,
    turnRunning: state.turn.tag !== 'idle',
    connected: state.connected,
  }
}

function sessionStateEqual(left: WorkingDirectorySessionState, right: WorkingDirectorySessionState): boolean {
  return left.threadId === right.threadId
    && left.workspace === right.workspace
    && left.providerId === right.providerId
    && left.providerLabel === right.providerLabel
    && left.permissionMode === right.permissionMode
    && left.remoteLocation === right.remoteLocation
    && left.projects === right.projects
    && left.turnRunning === right.turnRunning
    && left.connected === right.connected
}

function useWorkingDirectorySnapshot(host: ClientHostService): WorkingDirectorySnapshot {
  const cached = useRef<{ raw: unknown; parsed: WorkingDirectorySnapshot } | undefined>(undefined)
  const getSnapshot = useMemo(() => () => {
    const raw = host.snapshot().snapshot?.extensions[WORKING_DIRECTORY_STATE]
    if (cached.current && cached.current.raw === raw) return cached.current.parsed
    const parsed = parseWorkingDirectorySnapshot(raw)
    cached.current = { raw, parsed }
    return parsed
  }, [host])
  return useSyncExternalStore(host.subscribe, getSnapshot, getSnapshot)
}

function WorkingDirectoryPopover({
  anchor,
  workspaceId,
  paneId,
  currentDirectory,
  sessionState,
  wdState,
  session,
  host,
  close,
}: {
  anchor: HTMLElement
  workspaceId: string
  paneId: string
  currentDirectory: string
  sessionState: WorkingDirectorySessionState
  wdState: WorkingDirectorySnapshot
  session: ClientSessionService
  host: ClientHostService
  close(): void
}): ReactNode {
  const root = useRef<HTMLDivElement>(null)
  const [pathInput, setPathInput] = useState(currentDirectory)
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [copied, setCopied] = useState(false)
  const activeAcp = Boolean(sessionState.threadId && isAgentChatId(sessionState.threadId))
  const isDraft = !sessionState.threadId
  const changeDisabled = Boolean(busy) || sessionState.turnRunning || !sessionState.connected

  const bounds = anchor.getBoundingClientRect()
  const popoverWidth = 344
  const left = Math.max(10, Math.min(bounds.left, window.innerWidth - popoverWidth - 10))
  const top = Math.max(10, Math.min(bounds.bottom + 6, window.innerHeight - 440))

  useEffect(() => {
    setPathInput(currentDirectory)
  }, [currentDirectory])

  useEffect(() => {
    const dismiss = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!root.current?.contains(target) && !anchor.contains(target)) close()
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', escape)
    }
  }, [anchor, close])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  const run = async (key: string, action: () => Promise<boolean>): Promise<void> => {
    if (busy) return
    setBusy(key)
    setError(undefined)
    try {
      const shouldClose = await action()
      if (shouldClose) close()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(undefined)
    }
  }

  const copyPath = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(currentDirectory)
      setCopied(true)
    } catch {
      setError('Could not copy the path to the clipboard.')
    }
  }

  const openInFinder = (): void => {
    void run('finder', async () => {
      await host.call(WORKING_DIRECTORY_OPEN_FINDER, { path: currentDirectory })
      return false
    })
  }

  const applyDraftDirectory = async (candidate: string): Promise<boolean> => {
    const result = await host.call(WORKING_DIRECTORY_VALIDATE, { path: candidate })
    if (!isRecord(result) || typeof result.directory !== 'string') {
      throw new Error('Could not validate that folder.')
    }
    const resolved = result.directory
    if (session.setWorkingDirectory) {
      const updated = session.setWorkingDirectory(resolved)
      if (!updated) throw new Error('Wait for the current turn to finish before changing the folder.')
    } else {
      const matched = sessionState.projects.find((project) => sameDirectoryPath(project.primaryRoot, resolved))
      if (!matched) throw new Error('Reload Alto to switch to an unregistered folder.')
      session.retargetNewThread(matched)
    }
    return true
  }

  const applyCodexDirectory = async (candidate: string): Promise<boolean> => {
    if (!sessionState.threadId) return applyDraftDirectory(candidate)
    await host.call(WORKING_DIRECTORY_SET, { threadId: sessionState.threadId, path: candidate })
    return true
  }

  const openNewPane = async (candidate: string): Promise<boolean> => {
    await host.call(WORKING_DIRECTORY_OPEN_PANE, {
      path: candidate,
      ...(sessionState.threadId ? { anchorThreadId: sessionState.threadId } : {}),
      anchor: { workspaceId, paneId },
      ...(sessionState.providerId ? { providerId: sessionState.providerId } : {}),
      permissionMode: sessionState.permissionMode,
      direction: 'horizontal',
    })
    return true
  }

  const startNewChatHere = async (candidate: string): Promise<boolean> => {
    const result = await host.call(WORKING_DIRECTORY_VALIDATE, { path: candidate })
    if (!isRecord(result) || typeof result.directory !== 'string') {
      throw new Error('Could not validate that folder.')
    }
    const resolved = result.directory
    const previousProvider = sessionState.providerId
    const matched = sessionState.projects.find((project) => sameDirectoryPath(project.primaryRoot, resolved))
    session.newThread(matched ?? null)
    if (previousProvider && previousProvider !== session.snapshot().providerId) {
      await session.setProvider?.(previousProvider)
    }
    session.setWorkingDirectory?.(resolved)
    return true
  }

  const applyDirectory = (candidate: string, key = 'apply'): void => {
    const trimmed = candidate.trim()
    if (!trimmed || changeDisabled) return
    if (isDraft) {
      void run(key, () => applyDraftDirectory(trimmed))
    } else if (!activeAcp) {
      void run(key, () => applyCodexDirectory(trimmed))
    } else {
      void run(key, () => openNewPane(trimmed))
    }
  }

  const browse = (): void => {
    if (changeDisabled || !wdState.canBrowse) return
    void run('browse', async () => {
      const result = await host.call(WORKING_DIRECTORY_PICK, { initialDirectory: currentDirectory })
      if (!isRecord(result) || result.cancelled === true || typeof result.directory !== 'string') {
        return false
      }
      setPathInput(result.directory)
      if (isDraft) return applyDraftDirectory(result.directory)
      if (!activeAcp) return applyCodexDirectory(result.directory)
      return false
    })
  }

  const submitForm = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    applyDirectory(pathInput, 'apply')
  }

  const savedRoots = new Set(sessionState.projects.map((project) => project.primaryRoot))
  const recentOnly = wdState.recentDirectories.filter((directory) => !savedRoots.has(directory))
  const trimmedInput = pathInput.trim()

  return createPortal(
    <div
      className={`${uiStyles.panel} working-directory-popover`}
      role="dialog"
      aria-label="Working directory"
      style={{ left, top }}
      ref={root}
    >
      <header className="working-directory-header">
        <strong>Working directory</strong>
        <div className="working-directory-header-actions">
          <button
            className={`${uiStyles.iconButton} working-directory-icon-action`}
            type="button"
            aria-label={copied ? 'Copied working directory path' : 'Copy working directory path'}
            title={copied ? 'Copied' : 'Copy path'}
            onClick={() => void copyPath()}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
          {wdState.canBrowse && (
            <button
              className={`${uiStyles.iconButton} working-directory-icon-action`}
              type="button"
              aria-label="Open working directory in Finder"
              title="Open in Finder"
              disabled={Boolean(busy)}
              onClick={openInFinder}
            >
              {busy === 'finder' ? <LoaderCircle className="is-spinning" size={13} /> : <FolderOpen size={13} />}
            </button>
          )}
        </div>
      </header>

      <div className="working-directory-current" title={currentDirectory}>
        <code>{currentDirectory}</code>
      </div>

      {error && <p className="working-directory-feedback is-error" role="alert">{error}</p>}

      {sessionState.turnRunning && (
        <p className="working-directory-feedback">
          Wait for the current turn to finish before changing the working directory.
        </p>
      )}

      {!sessionState.turnRunning && activeAcp && (
        <p className="working-directory-feedback">
          Active {sessionState.providerLabel ?? 'agent'} chats stay in their starting folder. Choose a folder to open a new pane or start a fresh chat here.
        </p>
      )}

      <form className="working-directory-form" onSubmit={submitForm}>
        <input
          className={`${uiStyles.field} working-directory-input`}
          aria-label="Local working directory path"
          autoComplete="off"
          spellCheck={false}
          placeholder="/path/to/folder or ~/project"
          value={pathInput}
          disabled={changeDisabled}
          onChange={(event) => {
            setPathInput(event.target.value)
            if (error) setError(undefined)
          }}
        />
        <div className="working-directory-form-actions">
          {wdState.canBrowse && (
            <button
              className={`${uiStyles.button} working-directory-action-btn`}
              type="button"
              disabled={changeDisabled}
              onClick={browse}
            >
              {busy === 'browse' ? <LoaderCircle className="is-spinning" size={12} /> : <FolderSearch size={12} />}
              <span>Browse…</span>
            </button>
          )}
          <div className="working-directory-submit-group">
            {activeAcp ? (
              <>
                <button
                  className={`${uiStyles.button} working-directory-action-btn`}
                  type="button"
                  disabled={changeDisabled || !trimmedInput}
                  title="Start a new chat in this pane at the entered folder"
                  onClick={() => void run('new-here', () => startNewChatHere(trimmedInput))}
                >
                  {busy === 'new-here' ? <LoaderCircle className="is-spinning" size={12} /> : <RotateCcw size={12} />}
                  <span>New here</span>
                </button>
                <button
                  className={`${uiStyles.button} primary working-directory-action-btn`}
                  type="submit"
                  disabled={changeDisabled || !trimmedInput}
                  title="Open a new chat pane beside this one at the entered folder"
                >
                  {busy === 'apply' ? <LoaderCircle className="is-spinning" size={12} /> : <PanelRight size={12} />}
                  <span>Open beside</span>
                </button>
              </>
            ) : (
              <button
                className={`${uiStyles.button} primary working-directory-action-btn`}
                type="submit"
                disabled={changeDisabled || !trimmedInput || sameDirectoryPath(trimmedInput, currentDirectory)}
              >
                {busy === 'apply' && <LoaderCircle className="is-spinning" size={12} />}
                <span>{isDraft ? 'Use folder' : 'Switch folder'}</span>
              </button>
            )}
          </div>
        </div>
      </form>

      {sessionState.projects.length > 0 && (
        <section className="working-directory-list" aria-label="Saved workspaces">
          <div className="working-directory-section-title">Workspaces</div>
          {sessionState.projects.map((project) => {
            const selected = sameDirectoryPath(project.primaryRoot, currentDirectory)
            const key = `project:${project.id}`
            return (
              <button
                className={`${uiStyles.row} working-directory-option${selected ? ' is-selected' : ''}`}
                type="button"
                title={project.primaryRoot}
                disabled={changeDisabled || (!activeAcp && selected)}
                key={project.id}
                onClick={() => applyDirectory(project.primaryRoot, key)}
              >
                <span className="working-directory-option-icon">
                  {busy === key ? <LoaderCircle className="is-spinning" size={13} /> : <Folder size={13} />}
                </span>
                <span className="working-directory-option-text">
                  <strong>{project.name}</strong>
                  <small>{compactDirectoryPath(project.primaryRoot)}</small>
                </span>
                {selected && <Check size={13} />}
              </button>
            )
          })}
        </section>
      )}

      {recentOnly.length > 0 && (
        <section className="working-directory-list" aria-label="Recent folders">
          <div className="working-directory-section-title">Recent folders</div>
          {recentOnly.map((directory) => {
            const selected = sameDirectoryPath(directory, currentDirectory)
            const key = `recent:${directory}`
            return (
              <button
                className={`${uiStyles.row} working-directory-option${selected ? ' is-selected' : ''}`}
                type="button"
                title={directory}
                disabled={changeDisabled || (!activeAcp && selected)}
                key={directory}
                onClick={() => applyDirectory(directory, key)}
              >
                <span className="working-directory-option-icon">
                  {busy === key ? <LoaderCircle className="is-spinning" size={13} /> : <Folder size={13} />}
                </span>
                <span className="working-directory-option-text">
                  <strong>{folderDisplayName(directory)}</strong>
                  <small>{compactDirectoryPath(directory)}</small>
                </span>
                {selected && <Check size={13} />}
              </button>
            )
          })}
        </section>
      )}
    </div>,
    document.body,
  )
}

function VisibleWorkingDirectoryControl({
  workspaceId,
  paneId,
  session,
  contexts,
  host,
}: WorkspacePaneAddonProps & {
  contexts: ClientWorkContextsService
  host: ClientHostService
}): ReactNode {
  const sessionState = useStoreSelector(session, selectSessionState, sessionStateEqual)
  const contextState = useSyncExternalStore(contexts.subscribe, contexts.snapshot)
  const wdState = useWorkingDirectorySnapshot(host)
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)

  const workTarget = sessionState.threadId ? contextState.threadTargets[sessionState.threadId] : undefined
  const override = sessionState.threadId ? wdState.threadDirectories[sessionState.threadId] : undefined
  const effectiveDirectory = effectiveLocalWorkingDirectory({
    sessionWorkspace: sessionState.workspace,
    ...(sessionState.remoteLocation ? { remoteLocation: sessionState.remoteLocation } : {}),
    ...(override ? { override } : {}),
    ...(workTarget ? { workTarget } : {}),
  })

  useEffect(() => {
    setOpen(false)
  }, [sessionState.threadId])

  if (!effectiveDirectory) return null

  const label = folderDisplayName(effectiveDirectory)

  return (
    <div className="working-directory-control">
      <button
        className="working-directory-trigger"
        type="button"
        ref={anchor}
        aria-label={`Working directory: ${effectiveDirectory}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`Working directory: ${effectiveDirectory}\nClick to view or change`}
        onClick={(event) => {
          event.stopPropagation()
          setOpen((value) => !value)
        }}
      >
        <Folder size={11} />
        <span className="working-directory-label">{label}</span>
      </button>
      {open && anchor.current && (
        <WorkingDirectoryPopover
          anchor={anchor.current}
          workspaceId={workspaceId}
          paneId={paneId}
          currentDirectory={effectiveDirectory}
          sessionState={sessionState}
          wdState={wdState}
          session={session}
          host={host}
          close={() => setOpen(false)}
        />
      )}
    </div>
  )
}

function WorkingDirectoryControl(
  props: WorkspacePaneAddonProps & {
    contexts: ClientWorkContextsService
    host: ClientHostService
  },
): ReactNode {
  return props.visible ? <VisibleWorkingDirectoryControl {...props} /> : null
}

const workingDirectoryClient: BrowserPlugin = (ctx) => {
  ctx.clientWorkspaceLayout.registerPaneAddon(ctx, {
    id: 'working-directory',
    placement: 'pane-title',
    order: 15,
    renderer: (props) => (
      <WorkingDirectoryControl
        {...props}
        contexts={ctx.clientWorkContexts}
        host={ctx.clientHost}
      />
    ),
  })
  ctx.clientUi.registerStyle(ctx, 'working-directory', String(styles))
}

workingDirectoryClient.inject = ['clientUi', 'clientHost', 'clientWorkContexts', 'clientWorkspaceLayout']

export default workingDirectoryClient

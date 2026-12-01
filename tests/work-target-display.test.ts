import { describe, expect, it } from 'vitest'
import { workTargetDisplay } from '../program/plugins/work-target-display.js'
import type { WorkCheckout } from '../program/plugins/work-contexts-api.js'

const local: WorkCheckout = {
  id: 'local', kind: 'local', projectId: 'alto', branch: 'main', label: 'Alto', location: '/work/alto',
}
const remote: WorkCheckout = {
  ...local, id: 'remote-feature', kind: 'remote', branch: 'feature', location: 'alto-feature',
  url: 'https://remote.example/workstations/alto-feature',
}
const providers = [{ id: 'remote', label: 'Remote', supportsExistingTarget: true, supportsBranchTarget: true }]
const session = {
  remoteLocation: 'Remote', remoteWorkspaceName: 'alto-feature', providerId: 'remote:codex',
  providers: [{ id: 'remote:codex', label: 'Codex on Remote', location: { id: 'remote', label: 'Remote' } }],
}

describe('pane execution location', () => {
  it('uses the selected checkout for the local folder and remote link', () => {
    expect(workTargetDisplay({}, local, [], providers)).toMatchObject({
      local: true, label: 'Local', location: '/work/alto', checkoutId: 'local', branch: 'main',
    })
    expect(workTargetDisplay({}, remote, [local], providers)).toMatchObject({
      local: false, label: 'Remote', location: 'alto-feature', branch: 'feature', url: remote.url,
    })
  })

  it('prefers the running remote workspace over the local checkout and selected target', () => {
    const display = workTargetDisplay({ ...session, remoteWorkspace: {
      name: 'actual-workstation', branch: 'remote-fix', url: 'https://remote.example/workstations/actual',
    } }, remote, [local, remote], providers)
    expect(display).toMatchObject({
      local: false, label: 'Remote', location: 'actual-workstation', branch: 'remote-fix',
      url: 'https://remote.example/workstations/actual',
    })
    expect(display?.checkoutId).toBeUndefined()
  })

  it('finds a legacy remote target only by its matching provider and workstation', () => {
    expect(workTargetDisplay(session, local, [local, remote], providers)).toMatchObject({
      branch: 'feature', url: remote.url,
    })
    const unrelated = { ...remote, kind: 'other-provider', branch: 'wrong' }
    const display = workTargetDisplay(session, local, [local, unrelated], providers)
    expect(display).toEqual({ local: false, label: 'Remote', location: 'alto-feature' })
  })

  it('does not report a local branch or link when remote metadata is unavailable', () => {
    expect(workTargetDisplay({ remoteLocation: 'Remote' }, local, [local, remote], providers))
      .toEqual({ local: false, label: 'Remote', location: 'Remote' })
    expect(workTargetDisplay({}, undefined, [], providers)).toBeUndefined()
  })

  it('only links to HTTP web destinations without embedded credentials', () => {
    for (const url of ['javascript:alert(1)', 'file:///local/path', 'https://user:password@remote.example', '/relative']) {
      expect(workTargetDisplay({}, { ...remote, url }, [], providers)?.url).toBeUndefined()
      expect(workTargetDisplay({ ...session, remoteWorkspace: { url } }, local, [], providers)?.url).toBeUndefined()
    }
  })
})

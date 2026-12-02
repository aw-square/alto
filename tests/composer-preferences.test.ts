import { describe, expect, it, vi } from 'vitest'
import {
  ComposerPreferenceController,
  parseComposerPreference,
} from '../program/plugins/composer.client.js'

describe('composer preferences', () => {
  it('defaults automatic expansion and unfocused visibility off', () => {
    expect(parseComposerPreference(undefined)).toEqual({
      version: 1,
      autoExpand: false,
      keepVisibleWhenUnfocused: false,
    })
    expect(parseComposerPreference(undefined, true, true)).toEqual({
      version: 1,
      autoExpand: true,
      keepVisibleWhenUnfocused: true,
    })
  })

  it('persists expansion and unfocused visibility changes and notifies subscribers', () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    }
    const controller = new ComposerPreferenceController(false, storage)
    const changed = vi.fn()
    const unsubscribe = controller.subscribe(changed)

    controller.setAutoExpand(true)
    controller.setKeepVisibleWhenUnfocused(true)

    expect(controller.snapshot()).toMatchObject({
      autoExpand: true,
      keepVisibleWhenUnfocused: true,
      revision: 2,
    })
    expect(changed).toHaveBeenCalledTimes(2)
    expect(new ComposerPreferenceController(false, storage).snapshot())
      .toMatchObject({ autoExpand: true, keepVisibleWhenUnfocused: true })
    unsubscribe()
  })
})

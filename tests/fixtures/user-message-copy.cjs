const { app, BrowserWindow } = require('./background-electron.cjs')
const { build } = require('esbuild')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
app.on('window-all-closed', () => {})

async function check() {
  await app.whenReady()
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      sourcefile: 'user-message-copy.tsx',
      loader: 'tsx',
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { ActivityTimeline } from './program/plugins/ui/activity'
        window.__copied = []
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (text) => {
              window.__copied.push(text)
            },
          },
        })
        const items = [
          {
            id: 'user:tall',
            kind: 'user',
            title: 'You',
            content: [
              'First paragraph with enough lines to let the rounded user bubble reach full workspace border radius.',
              'Second paragraph adding vertical height so the bottom-right corner curves above the copy button.',
              'Third paragraph ending with a [clickable link](https://example.com/docs) near the bottom edge.',
            ].join('\\n\\n'),
            timestamp: '10:57 AM',
          },
          {
            id: 'agent:1',
            kind: 'agent',
            title: 'Agent',
            content: 'Reply between messages.',
            status: 'completed',
            timestamp: '10:58 AM',
          },
          {
            id: 'user:short',
            kind: 'user',
            title: 'You',
            content: 'Short prompt',
            timestamp: '10:59 AM',
          },
        ]
        const root = createRoot(document.getElementById('root'))
        flushSync(() => root.render(<ActivityTimeline items={items} markdown />))
        window.frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        window.teardown = () => flushSync(() => root.unmount())
      `,
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    loader: { '.css': 'text' },
    define: { 'process.env.NODE_ENV': '"production"' },
  })

  const css = (await Promise.all([
    'src/client/styles.css',
    'program/plugins/ui/appearance-tokens.css',
    'program/plugins/ui/controls.css',
    'program/plugins/ui/surfaces.css',
    'program/plugins/theme.css',
    'program/plugins/ui/default.css',
    'program/plugins/workspace-appearance.css',
  ].map((file) => fs.readFile(file, 'utf8')))).join('\n').replace(/@import[^;]+;/g, '')

  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 760,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false },
  })
  const run = (code) => win.webContents.executeJavaScript(code).catch((error) => {
    throw new Error('Renderer check failed: ' + code, { cause: error })
  })
  const frames = () => run('frame()')

  const moveTo = async (x, y) => {
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) })
    await frames()
  }

  const movePath = async (fromX, fromY, toX, toY, steps = 20) => {
    for (let i = 0; i <= steps; i++) {
      const t = i / steps
      await moveTo(fromX + (toX - fromX) * t, fromY + (toY - fromY) * t)
    }
  }

  const clickAt = async (x, y) => {
    const rx = Math.round(x)
    const ry = Math.round(y)
    win.webContents.sendInputEvent({ type: 'mouseMove', x: rx, y: ry })
    win.webContents.sendInputEvent({ type: 'mouseDown', x: rx, y: ry, button: 'left', clickCount: 1 })
    win.webContents.sendInputEvent({ type: 'mouseUp', x: rx, y: ry, button: 'left', clickCount: 1 })
    await frames()
  }

  try {
    await win.loadURL('data:text/html,' + encodeURIComponent(
      '<!doctype html><html data-alto-theme="light" data-alto-theme-plugin="active"><style>'
      + css
      + 'body{margin:0;background:var(--canvas)}.workspace-layout-root{height:100vh;overflow:auto}#root{max-width:720px;margin:40px auto;padding:0 16px}</style>'
      + '<div class="workspace-layout-root"><div id="root"></div></div>',
    ))
    await run(bundle.outputFiles[0].text)
    await frames()

    for (const width of [1100, 360]) {
      win.setContentSize(width, 760)
      await frames()

      for (const id of ['user:tall', 'user:short']) {
        // Move mouse away to reset hover
        await moveTo(4, 4)

        const geom = await run(`(() => {
          const card = document.querySelector('.activity-user[data-activity-id="${id}"]')
          card.scrollIntoView({ block: 'center' })
          const cardRect = card.getBoundingClientRect()
          const btn = card.querySelector('.activity-message-copy')
          const btnRect = btn.getBoundingClientRect()
          const link = card.querySelector('a')
          const linkRect = link ? link.getBoundingClientRect() : null
          return {
            card: { left: cardRect.left, top: cardRect.top, right: cardRect.right, bottom: cardRect.bottom, width: cardRect.width, height: cardRect.height },
            btn: { left: btnRect.left, top: btnRect.top, right: btnRect.right, bottom: btnRect.bottom, cx: btnRect.left + btnRect.width / 2, cy: btnRect.top + btnRect.height / 2 },
            link: linkRect ? { cx: linkRect.left + linkRect.width / 2, cy: linkRect.top + linkRect.height / 2 } : null,
            radius: getComputedStyle(card).borderBottomRightRadius,
          }
        })()`)

        // 1. Resting state: hovering directly over the hidden copy button from outside does not reveal it
        await moveTo(geom.btn.cx, geom.btn.cy)
        const restingState = await run(`(() => {
          const card = document.querySelector('.activity-user[data-activity-id="${id}"]')
          const btn = card.querySelector('.activity-message-copy')
          return { hovered: card.matches(':hover'), btnPointerEvents: getComputedStyle(btn).pointerEvents }
        })()`)
        assert.equal(restingState.hovered, false, `Unexpected hover from below ${id} at width ${width}`)
        assert.equal(restingState.btnPointerEvents, 'none', `Button should stay inert before card hover (${id}, width ${width})`)

        // 2. Straight-down trajectory from inside the bubble directly above the copy button
        await run('window.__copied.length = 0')
        await moveTo(geom.btn.cx, geom.card.top + geom.card.height / 2)
        await movePath(geom.btn.cx, geom.card.top + geom.card.height / 2, geom.btn.cx, geom.btn.cy, 24)
        const straightState = await run(`(() => {
          const card = document.querySelector('.activity-user[data-activity-id="${id}"]')
          const btn = card.querySelector('.activity-message-copy')
          const hit = document.elementFromPoint(${Math.round(geom.btn.cx)}, ${Math.round(geom.btn.cy)})
          return {
            hovered: card.matches(':hover'),
            btnPointerEvents: getComputedStyle(btn).pointerEvents,
            hitIsBtn: Boolean(hit && btn.contains(hit)),
            hitTag: hit ? hit.tagName + '.' + hit.className : null,
          }
        })()`)
        assert.equal(straightState.hovered, true, `Lost hover moving straight down to copy button on ${id} (width ${width}, radius ${geom.radius}): ${JSON.stringify(straightState)}`)
        assert.equal(straightState.btnPointerEvents, 'auto', `Copy button pointer-events stayed none on ${id} (width ${width})`)
        assert.equal(straightState.hitIsBtn, true, `Hit test did not land on copy button on ${id} (width ${width}): ${JSON.stringify(straightState)}`)

        await clickAt(geom.btn.cx, geom.btn.cy)
        await frames()
        const copiedCount = await run('window.__copied.length')
        assert.equal(copiedCount, 1, `Clicking copy button did not copy prompt on ${id} (width ${width})`)

        // 3. Diagonal trajectory from inside the middle of the bubble across the timestamp to the copy button
        await moveTo(4, 4)
        await run('window.__copied.length = 0')
        const startX = geom.card.left + geom.card.width * 0.4
        const startY = geom.card.bottom - Math.min(20, geom.card.height / 2)
        await moveTo(startX, startY)
        await movePath(startX, startY, geom.btn.cx, geom.btn.cy, 24)
        const diagState = await run(`(() => {
          const card = document.querySelector('.activity-user[data-activity-id="${id}"]')
          const btn = card.querySelector('.activity-message-copy')
          const hit = document.elementFromPoint(${Math.round(geom.btn.cx)}, ${Math.round(geom.btn.cy)})
          return { hovered: card.matches(':hover'), hitIsBtn: Boolean(hit && btn.contains(hit)) }
        })()`)
        assert.equal(diagState.hovered, true, `Lost hover moving diagonally across timestamp on ${id} (width ${width}): ${JSON.stringify(diagState)}`)
        assert.equal(diagState.hitIsBtn, true, `Diagonal hit test missed copy button on ${id} (width ${width})`)

        // 4. Verify hover bridge never covers links inside the user bubble
        if (geom.link) {
          await moveTo(geom.link.cx, geom.link.cy)
          const linkHit = await run(`(() => {
            const card = document.querySelector('.activity-user[data-activity-id="${id}"]')
            const link = card.querySelector('a')
            const hit = document.elementFromPoint(${Math.round(geom.link.cx)}, ${Math.round(geom.link.cy)})
            return Boolean(hit && link.contains(hit))
          })()`)
          assert.equal(linkHit, true, `Link inside ${id} should remain clickable while hovered (width ${width})`)
        }
      }
    }

    await run('teardown()')
    console.log('User message copy button browser checks passed at 1100 and 360 pixels')
  } finally {
    win.destroy()
  }
}

check().then(() => app.exit(0), (error) => {
  console.error(error)
  app.exit(1)
})

// Real browser, API and worker with deterministic source media.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { fixture } from '../../ClyvoraAPI/services/convert/tests/fixture.ts'
import { shortcutUpdate } from '../src/core/updates.ts'

const f = await fixture()
let browser
let vite
try {
  vite = await createServer({ server: {
    host: '127.0.0.1',
    port: 5175,
    strictPort: true,
    proxy: {
      '/api/v1/convert': {
        target: f.origin,
        changeOrigin: true,
        headers: { origin: 'http://127.0.0.1:5173' },
        rewrite: path => path.slice('/api'.length),
      },
    },
  } })
  await vite.listen()
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH || [
    'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(existsSync)
  browser = await chromium.launch({ executablePath })
  const context = await browser.newContext({
    baseURL: 'http://127.0.0.1:5175',
    acceptDownloads: true,
    viewport: { width: 1280, height: 800 },
  })
  const page = await context.newPage()
  const errors = []
  const downloads = []
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('download', file => downloads.push(file))

  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const link = name => page.getByRole('link', { name, exact: true })
  const heading = name => page.getByRole('heading', { name, exact: true })
  const queue = page.getByRole('dialog', { name: 'Downloads', exact: true })
  const openQueue = () => button('Open download queue').click()
  const closeQueue = () => button('Close downloads', queue).click()
  const sample = 'http://media.clyvora.example'

  await page.goto('/')
  await openQueue()
  await queue.getByRole('heading', { name: 'Nothing here yet' }).waitFor()
  assert.ok(await queue.evaluate(el => el.getBoundingClientRect().height <= 480))
  await page.keyboard.press('Escape')
  await button('Supported services').click()
  await button('YouTube').focus()
  await page.getByRole('tooltip').filter({ hasText: 'Shorts' }).waitFor()
  await page.keyboard.press('Escape')

  await link('Open settings').click()
  await link('Audio').click()
  await page.getByRole('group', { name: 'Audio format', exact: true }).getByLabel('MP3', { exact: true }).check()
  await link('Download workspace').click()
  await page.getByLabel('Audio', { exact: true }).check()
  await page.getByLabel('Public media link').fill(sample + '/sample.mp4')
  const [automatic] = await Promise.all([
    page.waitForEvent('download', { timeout: 60000 }),
    button('Download').click(),
  ])
  const mp3 = join(f.root, 'download.mp3')
  await automatic.saveAs(mp3)
  const probe = await f.service.probe(mp3, AbortSignal.timeout(10000))
  assert.ok(probe.streams.some(stream => stream.codec_name === 'mp3'))
  await queue.getByText('Recent downloads (1)', { exact: true }).waitFor()
  await page.reload()
  await openQueue()
  await queue.getByText('Recent downloads (1)', { exact: true }).click()
  assert.equal(downloads.length, 1, 'Refresh must not replay automatic delivery')
  await Promise.all([page.waitForEvent('download'), button('Download again', queue).click()])
  await closeQueue()

  // Seed the result of source enumeration for the browser's real session.
  // Recovery, selection, queue actions, packaging and delivery use the real API.
  const owner = f.service.store.all('session').find(session => f.service.store.list(session.id, 'job', 1).length)
  assert.ok(owner, 'Expected a session with the browser download')
  const scan = f.service.store.create(owner.id, 'discovery', {
    tool: 'youtube-shorts',
    scope: 'all',
    url: 'https://www.youtube.com/@fixture/shorts',
    count: 3,
    scanned: 3,
    outcome: 'completed',
  }, 300000, 'ready')
  for (const id of ['one', 'two', 'three']) {
    f.service.store.addItem(scan.id, 'fixture:' + id, {
      provider: 'fixture', mediaId: id, url: sample + '/' + id + '.mp4', title: 'Clip ' + id, mediaType: 'video',
    })
  }
  await link('Open tools').click()
  await page.getByRole('link', { name: /YouTube Shorts/ }).click()
  const excluded = page.getByRole('checkbox', { name: 'Select Clip three' })
  await excluded.uncheck()
  await page.getByLabel('ZIP name (optional)').fill('Shorts fixture')
  await page.reload()
  await page.getByText('2 items selected', { exact: true }).waitFor()
  assert.equal(await excluded.isChecked(), false)
  assert.equal(await page.getByLabel('ZIP name (optional)').inputValue(), 'Shorts fixture')

  // Hold the worker until cancellation completes so the result is independent of CPU speed.
  const pipelineLimit = f.service.pipelineLimit
  f.service.pipelineLimit = 0
  await button('Download selection ZIP').click()
  await button('Cancel', queue).click()
  const retry = button('Retry unfinished items', queue).or(button('Retry failed items', queue))
  await retry.waitFor()
  await queue.locator('.state-cancelled').waitFor()
  f.service.pipelineLimit = pipelineLimit
  const [zip] = await Promise.all([
    page.waitForEvent('download', { timeout: 60000 }),
    retry.click(),
  ])
  assert.equal(zip.suggestedFilename(), 'Shorts fixture.zip')
  const zipPath = join(f.root, 'download.zip')
  await zip.saveAs(zipPath)
  const report = JSON.parse(execFileSync(process.env.PYTHON || 'python', [
    '-c',
    'import json, sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); print(json.dumps({"bad": z.testzip(), "titles": sorted(i["title"] for i in json.loads(z.read("manifest.json"))), "media": len([n for n in z.namelist() if n.endswith(".mp4")])}))',
    zipPath,
  ], { encoding: 'utf8' }))
  assert.deepEqual(report, { bad: null, titles: ['Clip one', 'Clip two'], media: 2 })

  await closeQueue()
  await page.setViewportSize({ width: 390, height: 844 })
  await link('Open updates').click()
  await heading(shortcutUpdate.title).waitFor()
  const banner = page.getByRole('img', { name: /brass railway switch/ })
  await banner.evaluate(image => image.decode())
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  await page.goto('/about/privacy')
  await heading('What stays here. What goes online.').waitFor()
  await page.reload()
  await heading('What stays here. What goes online.').waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS: playable MP3, queue refresh and manual save, Tools selection recovery, cancellation, retry and ZIP contents, mobile Updates and Privacy.')
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  try {
    await browser?.close()
    vite?.httpServer?.closeAllConnections()
    await vite?.close()
  } finally {
    f.server.closeAllConnections()
    await f.close()
  }
}

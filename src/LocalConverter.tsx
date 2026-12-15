import { MorphText } from './MorphText'
import Mascot from './components/Mascot'
import { Icon } from './components/Icon'
import { ChoiceGroup } from './ChoiceGroup'
import { memo, useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { detectFile, FileDetectionError } from './core/detection'
import { formatBytes } from './core/format'
import { assessMemoryRisk } from './core/metrics'
import './LocalConverter.css'
import { outputFilename, uniqueFilename } from './core/naming'
import { applyCompatibleSettings, mergePreferences, preferenceSubset } from './core/preferences'
import { readInterfacePreferences } from './core/interfacePreferences'
import { readVideoMetadata } from './core/localMetadata'
import { LARGE_LOCAL_FILE_BYTES, validateLocalFileSize } from './core/localLimits'
import type { SavedPreferences } from './core/preferences'
import { getOutputFormats, isSupportedPair, isVideoFormat } from './core/registry'
import ErrorDetails from './components/ErrorDetails'
import LocalPreview from './components/LocalPreview'
import { canPreview } from './core/preview'
import { queueReducer } from './core/queue'
import type { QueueAction } from './core/queue'
import type {
  AudioBitrate,
  AudioChannels,
  AudioSampleRate,
  ConversionEngine,
  ConversionOptions,
  QueueItem,
  VideoQuality,
  VideoResolution,
} from './core/types'

const ACCEPT = [
  '.mp3', '.wav', '.ogg', '.opus', '.mp4', '.webm', '.mkv', '.m4a', '.aac', '.flac', '.ts',
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'video/mp4', 'video/webm',
].join(',')
const PREFERENCE_KEY = 'clyvora-convert-media-preferences-v2'
const AUDIO_BITRATES: AudioBitrate[] = [96, 128, 192, 256, 320]
const VIDEO_RESOLUTIONS: Array<{ label: string; value: VideoResolution }> = [
  { label: 'Original', value: 'original' },
  { label: '1080p', value: 1080 },
  { label: '720p', value: 720 },
  { label: '480p', value: 480 },
]
const VIDEO_QUALITIES: Array<{ label: string; value: VideoQuality }> = [
  { label: 'Smaller file', value: 'smaller' },
  { label: 'Balanced', value: 'balanced' },
  { label: 'Higher quality', value: 'high' },
]

interface Notice { message: string; tone: 'error' | 'success' | 'info' }

function makeId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
}

function friendlyError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') return 'Conversion cancelled. You can retry immediately.'
  if (error instanceof Error) return error.message
  return 'Conversion failed. The file may be damaged, unsupported, or too large for this browser.'
}

function loadPreferences(): SavedPreferences {
  try {
    const value = JSON.parse(localStorage.getItem(PREFERENCE_KEY) ?? '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch { return {} }
}

function savePreferences(preferences: SavedPreferences): void {
  try { localStorage.setItem(PREFERENCE_KEY, JSON.stringify(preferences)) } catch { /* Optional storage. */ }
}

function triggerDownload(url: string, name: string): void {
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.hidden = true
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
}

function statusLabel(item: QueueItem): string {
  if (item.phaseLabel) return item.phaseLabel
  return {
    ready: 'Ready', 'loading-engine': 'Loading engine', converting: 'Converting', completed: 'Complete',
    failed: 'Needs attention', cancelled: 'Cancelled',
  }[item.status]
}

function LocalConverter({ active, onShow }: { active: boolean; onShow: () => void }) {
  const [items, dispatch] = useReducer(queueReducer, [])
  const [dropActive, setDropActive] = useState(false)
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false), [cancelling, setCancelling] = useState(false)
  const busyRef = useRef(false), importing = useRef<AbortController | null>(null), mounted = useRef(true)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [appliedCount, setAppliedCount] = useState<number | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const focusFormatFor = useRef<string | null>(null)
  const itemsRef = useRef(items)
  const [initialPreferences] = useState(loadPreferences)
  const preferencesRef = useRef<SavedPreferences>(initialPreferences)
  const mediaEngineRef = useRef<ConversionEngine | null>(null)
  const metadataPending = useRef<QueueItem[]>([])
  const metadataReaders = useRef(new Map<string, AbortController>())
  const abortRef = useRef<AbortController | null>(null)
  const activeIdRef = useRef<string | null>(null)
  const cancelledBatchRef = useRef(false)
  const optionsRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => { itemsRef.current = items }, [items])
  useEffect(() => {
    if (!notice || notice.tone === 'error') return
    const timeout = window.setTimeout(() => setNotice(null), 5_000)
    return () => window.clearTimeout(timeout)
  }, [notice])
  useEffect(() => {
    mounted.current = true
    const readers = metadataReaders.current
    return () => {
      mounted.current = false
      cancelledBatchRef.current = true
      importing.current?.abort()
      metadataPending.current = []
      for(const reader of readers.values())reader.abort()
      abortRef.current?.abort()
      mediaEngineRef.current?.dispose?.()
      for (const item of itemsRef.current) if (item.outputUrl) URL.revokeObjectURL(item.outputUrl)
    }
  }, [])

  const selected = items.find((item) => item.id === selectedId) ?? null
  const activeCount = items.filter((item) => ['ready', 'failed', 'cancelled'].includes(item.status)).length
  const completedCount = items.filter((item) => item.status === 'completed').length
  const retainedOutputBytes = items.reduce((total,item)=>total+(item.outputBlob?.size||0),0)
  const lossless = selected?.options.outputFormat === 'wav' || selected?.options.outputFormat === 'flac'
  const queueTitle = busy ? 'Converting your files…' : completedCount === items.length && items.length ? `${items.length} ${items.length === 1 ? 'file' : 'files'} complete.` : items.every(item => item.status === 'ready') ? `${items.length} ${items.length === 1 ? 'file' : 'files'} ready.` : 'Your conversion files'

  useEffect(() => { if (!active) { setSelectedId(null); setPreviewId(null) } }, [active])
  useEffect(() => { setAppliedCount(null) }, [selectedId])

  useEffect(() => {
    if (!selectedId) return
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const dialog = optionsRef.current
    const selector = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), summary'
    const focusables = () => Array.from(dialog?.querySelectorAll<HTMLElement>(selector) ?? []).filter(element => !element.closest('details:not([open])') || element.tagName === 'SUMMARY')
    requestAnimationFrame(() => focusables()[0]?.focus())
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setSelectedId(null); return }
      if (event.key !== 'Tab') return
      const elements = focusables()
      if (!elements.length) return
      const first = elements[0]
      const last = elements[elements.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      requestAnimationFrame(() => { const trigger = returnFocusRef.current; if (trigger?.isConnected && !trigger.closest('[hidden]')) trigger.focus() })
    }
  }, [selectedId])

  const apply = useCallback((action: QueueAction) => {
    itemsRef.current = queueReducer(itemsRef.current, action)
    dispatch(action)
  }, [])
  const patchItem = useCallback((id: string, patch: Partial<QueueItem>) => apply({ type: 'update', id, patch }), [apply])
  const readPendingMetadata = useCallback(function pump() {
    while(mounted.current && metadataReaders.current.size < 2 && metadataPending.current.length) {
      const item = metadataPending.current.shift()!
      if(!itemsRef.current.some(current=>current.id===item.id))continue
      const controller = new AbortController()
      metadataReaders.current.set(item.id, controller)
      void readVideoMetadata(item.file, controller.signal).then(metadata=>{
        if(mounted.current && !controller.signal.aborted && itemsRef.current.some(current=>current.id===item.id)) {
          patchItem(item.id, {sourceWidth:metadata.width,sourceHeight:metadata.height,sourceDurationSeconds:metadata.duration})
        }
      }).catch(()=>{/* Optional browser details must not block conversion. */}).finally(()=>{
        metadataReaders.current.delete(item.id)
        pump()
      })
    }
  }, [patchItem])

  const firstWaiting = items.find(item=>['ready','failed','cancelled'].includes(item.status))
  useEffect(()=>{
    if(!active || busy || !firstWaiting)return
    const connection = (navigator as Navigator & {connection?:{saveData?:boolean;effectiveType?:string}}).connection
    if(connection?.saveData || ['slow-2g','2g'].includes(connection?.effectiveType || ''))return
    let stopped = false
    void import('./engines/audio').then(({MediaConversionEngine})=>{
      if(stopped || !mounted.current || busyRef.current)return
      const engine = mediaEngineRef.current ?? new MediaConversionEngine()
      mediaEngineRef.current = engine
      return engine.prepare?.(firstWaiting.detected, firstWaiting.options)
    }).catch(()=>{/* A failed warm-up can be retried by Convert. */})
    return()=>{stopped=true}
  }, [active,busy,firstWaiting])

  const updateOptions = (item: QueueItem, patch: Partial<ConversionOptions>) => {
    const options = { ...item.options, ...patch }
    patchItem(item.id, { options })
    preferencesRef.current = { ...preferencesRef.current, [item.detected.format]: preferenceSubset(options) }
    savePreferences(preferencesRef.current)
  }

  const addFiles = useCallback(async (files: File[]) => {
    if (!files.length || importing.current || busyRef.current) return 0
    const controller = new AbortController()
    importing.current = controller; setAdding(true)
    setNotice(null)
    onShow()
    const additions: QueueItem[] = []
    const errors: string[] = []
    const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
    for (const file of files) {
      if (controller.signal.aborted) break
      try {
        validateLocalFileSize(file.size)
        const detected = await detectFile(file)
        if (controller.signal.aborted) break
        const risk = assessMemoryRisk(file.size, detected.kind, deviceMemory)
        additions.push({
          id: makeId(), file, detected, options: mergePreferences(detected.format, preferencesRef.current),
          status: 'ready', progress: 0,
          warning: risk.level === 'heavy' ? `${risk.label}: ${risk.detail}` : undefined,
        })
      } catch (error) {
        const message = error instanceof FileDetectionError || error instanceof Error ? error.message : 'Could not inspect this file.'
        errors.push(`${file.name}: ${message}`)
      }
    }
    importing.current = null
    if (mounted.current) setAdding(false)
    if (!mounted.current || controller.signal.aborted) return 0
    if (additions.length) {
      apply({ type: 'add', items: additions })
      metadataPending.current.push(...additions.filter(item=>item.detected.kind==='video'))
      readPendingMetadata()
    }
    if (errors.length) setNotice({ message: errors.join(' '), tone: 'error' })
    return additions.length
  }, [onShow,apply,readPendingMetadata])

  const runOne = async (id: string, usedNames: Set<string>): Promise<void> => {
    const item = itemsRef.current.find((entry) => entry.id === id)
    if (!item || item.status === 'completed') return
    const controller = new AbortController()
    const startedAt = performance.now()
    abortRef.current = controller
    activeIdRef.current = id
    patchItem(id, { status: 'loading-engine', progress: null, error: undefined, phaseLabel: 'Loading local media engine' })
    try {
      const { MediaConversionEngine } = await import('./engines/audio')
      controller.signal.throwIfAborted()
      if (!mounted.current) return
      const engine = mediaEngineRef.current ?? new MediaConversionEngine()
      mediaEngineRef.current = engine
      let lastProgressAt = -Infinity, lastLabel: string | undefined
      const blob = await engine.convert(item.file, item.detected, item.options, controller.signal, (progress, label) => {
        if (!mounted.current || controller.signal.aborted) return
        const now = performance.now()
        if(label===lastLabel && progress!==null && progress<1 && now-lastProgressAt<100)return
        lastProgressAt=now;lastLabel=label
        patchItem(id, {
          status: label?.startsWith('Loading') ? 'loading-engine' : 'converting',
          progress: progress !== null && Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : null,
          phaseLabel: label,
        })
      })
      controller.signal.throwIfAborted()
      if (!mounted.current) return
      const name = uniqueFilename(outputFilename(item.file.name, item.options.outputFormat), usedNames)
      usedNames.add(name.toLowerCase())
      const url = URL.createObjectURL(blob)
      patchItem(id, {
        status: 'completed', progress: 1, phaseLabel: undefined, outputBlob: blob, outputUrl: url,
        outputName: name, durationMs: performance.now() - startedAt,
      })
      if (readInterfacePreferences().autoDownload) triggerDownload(url, name)
    } catch (error) {
      const cancelled = controller.signal.aborted
      if (!mounted.current) return
      patchItem(id, {
        status: cancelled ? 'cancelled' : 'failed', progress: 0, phaseLabel: undefined,
        error: cancelled ? 'Conversion cancelled. You can retry immediately.' : friendlyError(error),
      })
    } finally {
      abortRef.current = null
      activeIdRef.current = null
    }
  }

  const convertAll = async () => {
    if (busyRef.current || importing.current) return
    busyRef.current = true
    setBusy(true)
    setCancelling(false)
    cancelledBatchRef.current = false
    const usedNames = new Set(itemsRef.current.flatMap((item) => item.outputName ? [item.outputName.toLowerCase()] : []))
    try {
      for (const item of itemsRef.current) {
        if (cancelledBatchRef.current || !mounted.current) break
        if (['ready', 'failed', 'cancelled'].includes(item.status)) {
          if (item.status !== 'ready') patchItem(item.id, { status: 'ready', error: undefined })
          await runOne(item.id, usedNames)
        }
      }
    } finally {
      busyRef.current = false
      if (mounted.current) { setBusy(false); setCancelling(false) }
    }
  }

  const cancel = () => {
    setCancelling(true)
    cancelledBatchRef.current = true
    abortRef.current?.abort()
    mediaEngineRef.current?.cancel?.()
    apply({ type: 'cancelQueued' })
  }

  const remove = (item: QueueItem) => {
    if (item.id === activeIdRef.current) return
    if (item.outputUrl) URL.revokeObjectURL(item.outputUrl)
    if (previewId === item.id) setPreviewId(null)
    apply({ type: 'remove', id: item.id })
    metadataReaders.current.get(item.id)?.abort()
  }

  const reset = () => {
    if (busyRef.current || importing.current) return
    for (const item of itemsRef.current) if (item.outputUrl) URL.revokeObjectURL(item.outputUrl)
    setPreviewId(null)
    apply({ type: 'reset' })
    metadataPending.current = []
    for(const reader of metadataReaders.current.values())reader.abort()
  }

  const convertAgain = (item: QueueItem) => {
    if (busyRef.current || importing.current) return
    if (item.outputUrl) URL.revokeObjectURL(item.outputUrl)
    if (previewId === item.id) setPreviewId(null)
    focusFormatFor.current = item.id
    patchItem(item.id, { status: 'ready', progress: 0, outputUrl: undefined, outputBlob: undefined, outputName: undefined, durationMs: undefined, error: undefined })
  }

  const clearCompleted = () => {
    if (importing.current) return
    const completed = itemsRef.current.filter(item => item.status === 'completed')
    for (const item of completed) if (item.outputUrl) URL.revokeObjectURL(item.outputUrl)
    if (completed.some(item => item.id === previewId)) setPreviewId(null)
    apply({ type: 'clearCompleted' })
  }
  const compatible = selected ? items.filter(item => item.id !== selected.id && ['ready','failed','cancelled'].includes(item.status) && isSupportedPair(item.detected.format, selected.options.outputFormat)) : []
  const applyToCompatible = () => {
    if (!selected || busyRef.current || importing.current) return
    for (const item of compatible) patchItem(item.id, { options: applyCompatibleSettings(selected.options, item.detected.format, item.options) })
    setAppliedCount(compatible.length)
  }

  return <div className="local-workspace" hidden={!active}>

    {adding && <p className="notice notice-info" role="status">Checking your files…</p>}

    {notice && <div className={`notice notice-${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'}>
      <span>{notice.message}</span>
      <button className="dismiss-button" type="button" onClick={() => setNotice(null)} aria-label="Dismiss message"><Icon name="close"/></button>
    </div>}

    <div className="local-studio">
      <header className="local-studio-header">
        <div>
          <h2>Convert audio &amp; video</h2>
          <p>Change formats or extract audio from video.</p>
        </div>
        <Mascot pose="local"/>
      </header>
      <div className="local-studio-layout">
        <div
          className={`local-file-drop-target${dropActive ? ' is-dragging-files' : ''}`}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            event.dataTransfer.dropEffect = busy || adding ? 'none' : 'copy'
            if (!busy && !adding) setDropActive(true)
          }}
          onDragLeave={(event) => {
            const destination = event.relatedTarget
            if (!(destination instanceof Node) || !event.currentTarget.contains(destination)) setDropActive(false)
          }}
          onDrop={(event) => {
            if (!event.dataTransfer.types.includes('Files') && !event.dataTransfer.files.length) return
            event.preventDefault()
            setDropActive(false)
            void addFiles(Array.from(event.dataTransfer.files))
          }}
        >
        <input ref={inputRef} type="file" accept={ACCEPT} multiple hidden onChange={(event) => { void addFiles(Array.from(event.target.files ?? [])); event.currentTarget.value = '' }} />
    {items.length === 0 ? <section className="local-file-workspace local-file-panel" aria-labelledby="local-title">
      <div className="local-file-toolbar"><h2 id="local-title">Files</h2></div>
      <div className="drop-zone">

        <span className="local-drop-icon" aria-hidden="true"><Icon name="audio"/></span>
        <h3>Drop audio or video here</h3>
        <p>Files under 2 GB each</p>
        <button className="primary-button" type="button" disabled={adding} onClick={() => inputRef.current?.click()}>Choose files</button>
      </div>
    </section> : <section className="local-file-workspace local-file-panel" aria-labelledby="queue-title">
      <div className="local-file-toolbar">
        <h2 id="queue-title" aria-live="polite"><MorphText>{queueTitle}</MorphText></h2>
        <div className="local-toolbar-actions">
          {completedCount < items.length && <button className="text-button" type="button" disabled={busy || adding} onClick={reset}>Clear files</button>}
          {completedCount > 0 && <button className="text-button" type="button" disabled={adding} onClick={clearCompleted}>Clear completed</button>}
          <button className="secondary-button" type="button" disabled={busy || adding} onClick={() => inputRef.current?.click()}>Add files</button>
        </div>
      </div>

      <div className="queue" aria-label="Conversion files">
        {items.map((item) => <article className={`local-file-row status-${item.status}`} key={item.id}>
          <div className="file-icon" aria-hidden="true"><Icon name={item.detected.kind === 'video' ? 'video' : 'audio'}/></div>
          <div className="file-details">
            <h3 title={item.outputName || item.file.name}>{item.outputName || item.file.name}</h3>
            {item.status === 'completed' ? (
              <p className="local-result-source" title={item.file.name}>From <span>{item.file.name}</span>{item.sourceDurationSeconds ? ` · ${item.detected.format.toUpperCase()} · ${Math.round(item.sourceDurationSeconds)}s` : ''}</p>
            ) : (
              <p>{item.detected.format.toUpperCase()}{item.sourceDurationSeconds ? ` · ${Math.round(item.sourceDurationSeconds)}s` : ''} · {formatBytes(item.file.size)}</p>
            )}
            {item.warning && <p className="warning">{item.warning}</p>}
            {item.error && <p className="error-text" role="alert">{item.error}</p>}
            {item.status === 'failed' && <ErrorDetails area="local" code="LOCAL_CONVERSION_FAILED" state={item.status} options={item.options}/>}
          </div>
          {item.status !== 'completed' && <div className="local-file-actions local-file-options"><label className="format-select">
            <span className="sr-only">Output format for {item.file.name}</span>
            <select ref={element => {
              if (!element || focusFormatFor.current !== item.id) return
              focusFormatFor.current = null
              element.focus()
            }} value={item.options.outputFormat} disabled={busy} onChange={(event) => updateOptions(item, { outputFormat: event.target.value as ConversionOptions['outputFormat'] })}>
              {getOutputFormats(item.detected.format).map((format) => <option key={format} value={format}>{format.toUpperCase()}</option>)}
            </select>
          </label>
          <button className="icon-button" type="button" disabled={busy} onClick={() => setSelectedId(item.id)} aria-label={`Options for ${item.file.name}`}>Options</button></div>}
          <div className="local-file-status" aria-live="polite">
            {item.status === 'completed' ? (
              <span className="local-result-complete"><Icon name="check"/> Complete</span>
            ) : (
              <span className={`local-state state-badge state-${item.status}`}><MorphText>{statusLabel(item)}</MorphText></span>
            )}
            {(item.status === 'converting' || item.status === 'loading-engine') && <progress value={item.progress ?? undefined} max={1} aria-label={`Conversion progress for ${item.file.name}`} />}
            {item.status === 'completed' && item.outputBlob && <small className="local-output-format">{item.options.outputFormat.toUpperCase()} · {formatBytes(item.outputBlob.size)}</small>}
          </div>
          {item.status === 'completed' && item.outputUrl && item.outputName && <div className="local-file-actions local-result-actions">
            {canPreview(item.outputBlob) && <button className="text-button" type="button" aria-expanded={previewId === item.id} onClick={() => setPreviewId(current => current === item.id ? null : item.id)}>{previewId === item.id ? 'Close preview' : 'Preview'}</button>}
            <button className="text-button" type="button" disabled={busy || adding} onClick={() => convertAgain(item)}>Convert again</button>
          </div>}
          {item.status === 'completed' && item.outputUrl && item.outputName &&
            <button className="download-button local-result-download" type="button" onClick={() => triggerDownload(item.outputUrl!, item.outputName!)}>
              <Icon name="download"/> Download
            </button>}
          <button className="remove-button dismiss-button" type="button" disabled={item.id === activeIdRef.current} onClick={() => remove(item)} aria-label={`Remove ${item.file.name}`}><Icon name="close"/></button>
          {previewId === item.id && item.outputUrl && item.outputBlob && <LocalPreview url={item.outputUrl} mime={item.outputBlob.type} name={item.outputName || item.file.name}/>}
        </article>)}
      </div>

      {(busy || activeCount > 0) && <div className="queue-actions local-convert-actions">
        <div>
          {busy ? <button className="danger-button" type="button" disabled={cancelling} onClick={cancel}>{cancelling ? 'Stopping…' : 'Cancel conversion'}</button>
            : <button className="primary-button" type="button" disabled={activeCount === 0 || adding} onClick={() => void convertAll()}><MorphText>{activeCount ? `Convert ${activeCount}` : 'Convert'}</MorphText></button>}
        </div>
      </div>}
      {retainedOutputBytes>=LARGE_LOCAL_FILE_BYTES&&<p className="field-note" role="status">Converted files are holding {formatBytes(retainedOutputBytes)} in this tab. Download and clear completed files to free memory before another large conversion.</p>}
    </section>}
        </div>

        <aside className="local-studio-sidebar" aria-label="Conversion information">
          {items.length ? <section className="local-studio-card">
            <h2>This batch</h2>
            <dl className="local-batch-summary" aria-live="polite">
              <div><dt>Files added</dt><dd>{items.length}</dd></div>
              <div><dt>Ready to save</dt><dd>{completedCount}</dd></div>
              {activeCount > 0 && <div><dt>Available to convert</dt><dd>{activeCount}</dd></div>}
            </dl>
            <progress max={items.length} value={completedCount} aria-label="Files converted"/>
          </section> : <section className="local-studio-card">
            <h2>Common formats</h2>
            <dl className="local-format-guide">
              <div><dt><Icon name="audio"/> Audio</dt><dd>MP3, WAV, FLAC</dd></div>
              <div><dt><Icon name="video"/> Video</dt><dd>MP4, WebM, MKV</dd></div>
            </dl>
            <p>Available output formats depend on the file you add.</p>
          </section>}
          <section className="local-studio-card local-studio-privacy">
            <h2><Icon name="privacy"/> On your device</h2>
            <p>{items.length ? 'Save converted files before closing or refreshing this tab.' : 'Your browser converts your files here. Nothing is uploaded.'}</p>
          </section>
        </aside>
      </div>
    </div>

    {selected && <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelectedId(null) }}>
      <div ref={optionsRef} className="options-dialog" role="dialog" aria-modal="true" aria-labelledby="options-title">
        <div className="dialog-heading">
          <div><p className="eyebrow">Conversion options</p><h2 id="options-title">{selected.file.name}</h2></div>
          <button className="remove-button dismiss-button" type="button" onClick={() => setSelectedId(null)} aria-label="Close options"><Icon name="close"/></button>
        </div>
        <div className="settings-body">
          <ChoiceGroup label="Output format" value={selected.options.outputFormat}
            choices={getOutputFormats(selected.detected.format).map(format => ({ value: format, label: format.toUpperCase() }))}
            onChange={value => updateOptions(selected, { outputFormat: value as ConversionOptions['outputFormat'] })} />
          <ChoiceGroup label="Audio quality" value={String(selected.options.audioBitrate)} disabled={lossless}
            choices={[
              { value: '128', label: 'Smaller', description: '128 kbps' },
              { value: '192', label: 'Balanced', description: '192 kbps' },
              { value: '320', label: 'Higher', description: '320 kbps' },
              ...(![128, 192, 320].includes(selected.options.audioBitrate) ? [{ value: String(selected.options.audioBitrate), label: 'Custom', description: `${selected.options.audioBitrate} kbps` }] : []),
            ]}
            onChange={value => updateOptions(selected, { audioBitrate: Number(value) as AudioBitrate })} />
          {lossless && <p className="field-note">Bitrate does not apply to {selected.options.outputFormat.toUpperCase()}. Channels and sample rate still affect the result.</p>}
          {isVideoFormat(selected.options.outputFormat) && <>
            <ChoiceGroup label="Video quality" value={selected.options.videoQuality}
              choices={VIDEO_QUALITIES.map(quality => ({ value: quality.value, label: quality.label }))}
              onChange={value => updateOptions(selected, { videoQuality: value as VideoQuality })} />
            <label className="setting-field">Maximum resolution
              <select value={selected.options.videoResolution} onChange={(event) => updateOptions(selected, { videoResolution: event.target.value === 'original' ? 'original' : Number(event.target.value) as VideoResolution })}>
                {VIDEO_RESOLUTIONS.map((resolution) => <option key={resolution.value} value={resolution.value}>{resolution.label}</option>)}
              </select>
            </label>
          </>}
          <details className="advanced-settings">
            <summary>Advanced audio <span aria-hidden="true">+</span></summary>
            <div className="option-grid">
              <label>Audio bitrate
                <select value={selected.options.audioBitrate} disabled={lossless} onChange={(event) => updateOptions(selected, { audioBitrate: Number(event.target.value) as AudioBitrate })}>
                  {AUDIO_BITRATES.map((bitrate) => <option key={bitrate} value={bitrate}>{bitrate} kbps</option>)}
                </select>
              </label>
              <label>Channels
                <select value={selected.options.audioChannels} onChange={(event) => updateOptions(selected, { audioChannels: (event.target.value === 'source' ? 'source' : Number(event.target.value)) as AudioChannels })}>
                  <option value="source">Keep source</option><option value="1">Mono</option><option value="2">Stereo</option>
                </select>
              </label>
              <label>Sample rate
                <select value={selected.options.audioSampleRate} onChange={(event) => updateOptions(selected, { audioSampleRate: (event.target.value === 'source' ? 'source' : Number(event.target.value)) as AudioSampleRate })}>
                  <option value="source">Keep source</option><option value="44100">{['opus', 'webm'].includes(selected.options.outputFormat) ? '44.1 → 48 kHz (Opus)' : '44.1 kHz'}</option><option value="48000">48 kHz</option>
                </select>
              </label>
            </div>
          </details>
        </div>
        <div className="settings-footer"><div><p className="dialog-note">Saved automatically on this device.</p>
          {compatible.length > 0 && <button className="text-button" type="button" disabled={busy || adding} onClick={applyToCompatible}>Apply to {compatible.length} compatible {compatible.length === 1 ? 'file' : 'files'}</button>}
          {appliedCount !== null && <p className="field-note" role="status">Settings applied to {appliedCount} {appliedCount === 1 ? 'file' : 'files'}. Completed files stay unchanged.</p>}
        </div>
        <button className="primary-button" type="button" onClick={() => setSelectedId(null)}>Done</button></div>
      </div>
    </div>}
  </div>
}

export default memo(LocalConverter)

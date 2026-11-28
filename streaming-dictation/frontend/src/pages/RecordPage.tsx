import { useState, useRef, useCallback, useEffect } from 'react'
import { api, type Transcript } from '../api/client'
import { RecordButton } from '../components/RecordButton'
import { TranscriptCard } from '../components/TranscriptCard'
import { useSettingsStore } from '../store/settingsStore'

type RecordState = 'idle' | 'recording' | 'processing' | 'error'

const CHUNK_INTERVAL_MS = 1000
/** Each chunk is retried before it is counted as lost (audit finding 7). */
const UPLOAD_ATTEMPTS = 3
const UPLOAD_RETRY_DELAY_MS = 100

/** A recording whose audio did not all arrive: finishing it would transcribe a truncated dictation. */
interface PartialUpload {
  id: string
  failedChunks: number
}

function getMimeType(): string {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4'
  ]
  return candidates.find(m => MediaRecorder.isTypeSupported(m)) ?? ''
}

export function RecordPage() {
  const [recordState, setRecordState] = useState<RecordState>('idle')
  const [errorMessage, setErrorMessage] = useState('')
  const [lastTranscript, setLastTranscript] = useState<Transcript | null>(null)
  const [partialUpload, setPartialUpload] = useState<PartialUpload | null>(null)
  const settings = useSettingsStore(s => s.settings)

  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const recordingIdRef = useRef<string | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const pendingChunksRef = useRef<Promise<void>>(Promise.resolve())
  const failedChunksRef = useRef(0)

  useEffect(() => {
    api.getSettings()
      .then(s => useSettingsStore.getState().setSettings(s))
      .catch(() => { /* non-fatal */ })
    api.warmup().catch(() => { /* non-fatal */ })
  }, [])

  /**
   * Upload one chunk, retrying a transient failure. Returns false when the chunk is still missing, so the caller
   * can refuse to pretend the recording is complete.
   */
  const uploadChunk = useCallback(async (id: string, data: ArrayBuffer): Promise<boolean> => {
    for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt += 1) {
      try {
        await api.streamChunk(id, data)
        return true
      } catch (err) {
        if (attempt === UPLOAD_ATTEMPTS) {
          failedChunksRef.current += 1
          console.warn(
            'Chunk upload failed after retries',
            err instanceof Error ? err.message : String(err)
          )
          return false
        }
        await new Promise(resolve => setTimeout(resolve, UPLOAD_RETRY_DELAY_MS * attempt))
      }
    }
    return false
  }, [])

  const startRecording = useCallback(async () => {
    setErrorMessage('')
    setPartialUpload(null)
    failedChunksRef.current = 0

    // Check mic availability
    if (!navigator.mediaDevices?.getUserMedia) {
      setErrorMessage('Your browser does not support microphone access. Please use a modern browser.')
      setRecordState('error')
      return
    }

    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('Permission') || msg.includes('NotAllowed') || msg.includes('denied')) {
        setErrorMessage('Microphone permission denied. Please allow microphone access in your browser settings and try again.')
      } else if (msg.includes('NotFound') || msg.includes('Requested device not found')) {
        setErrorMessage('No microphone found. Please connect a microphone and try again.')
      } else {
        setErrorMessage(`Microphone error: ${msg}`)
      }
      setRecordState('error')
      return
    }

    streamRef.current = stream

    let id: string
    try {
      const result = await api.startRecording()
      id = result.id
    } catch (err: unknown) {
      stream.getTracks().forEach(t => t.stop())
      streamRef.current = null
      setErrorMessage(err instanceof Error ? err.message : 'Failed to start recording session')
      setRecordState('error')
      return
    }

    recordingIdRef.current = id
    pendingChunksRef.current = Promise.resolve()

    const mimeType = getMimeType()
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    mediaRecorderRef.current = recorder

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0 && recordingIdRef.current) {
        const currentId = recordingIdRef.current
        // Chain chunk uploads to preserve ordering
        pendingChunksRef.current = pendingChunksRef.current.then(async () => {
          const buf = await e.data.arrayBuffer()
          await uploadChunk(currentId, buf)
        })
      }
    }

    recorder.start(CHUNK_INTERVAL_MS)
    setRecordState('recording')
  }, [uploadChunk])

  const stopRecording = useCallback(async () => {
    const recorder = mediaRecorderRef.current
    const id = recordingIdRef.current
    if (!recorder || !id) return

    setRecordState('processing')

    // Stop recorder and wait for final ondataavailable
    await new Promise<void>(resolve => {
      recorder.addEventListener('stop', () => resolve(), { once: true })
      recorder.stop()
    })

    // Stop mic tracks
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop())
      streamRef.current = null
    }

    // Wait for all in-flight chunk uploads
    await pendingChunksRef.current

    mediaRecorderRef.current = null
    recordingIdRef.current = null

    // Some audio never reached the backend: finishing now would silently transcribe a truncated dictation, so
    // stop and let the owner decide explicitly.
    const failedChunks = failedChunksRef.current
    if (failedChunks > 0) {
      setPartialUpload({ id, failedChunks })
      setErrorMessage(
        `${failedChunks} part${failedChunks === 1 ? '' : 's'} of the recording could not be uploaded. ` +
          'The transcript would be missing that audio. Finish anyway, or record again.'
      )
      setRecordState('error')
      return
    }

    try {
      const transcript = await api.finishRecording(id)
      setLastTranscript(transcript)
      setRecordState('idle')
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to process recording')
      setRecordState('error')
    }
  }, [])

  /** The owner explicitly accepted a transcript with missing audio. */
  const finishPartial = useCallback(async () => {
    const pending = partialUpload
    if (!pending) return
    setRecordState('processing')
    setErrorMessage('')
    try {
      const transcript = await api.finishRecording(pending.id)
      setLastTranscript(transcript)
      setPartialUpload(null)
      setRecordState('idle')
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to process recording')
      setRecordState('error')
    }
  }, [partialUpload])

  const handleToggle = useCallback(() => {
    if (recordState === 'idle' || recordState === 'error') {
      void startRecording()
    } else if (recordState === 'recording') {
      void stopRecording()
    }
  }, [recordState, startRecording, stopRecording])

  return (
    <div className="px-4 py-10 flex flex-col items-center gap-8 max-w-lg mx-auto">
      {settings && (
        <p className="text-xs text-slate-400 self-start">
          Cleanup model: <span className="font-semibold text-slate-600">{settings.default_cleanup_model}</span>
        </p>
      )}

      <RecordButton
        state={recordState}
        onToggle={handleToggle}
        errorMessage={errorMessage}
      />

      {partialUpload && recordState === 'error' && (
        <div className="flex flex-col items-center gap-3">
          <button
            type="button"
            onClick={() => { void finishPartial() }}
            className="px-4 py-2 rounded-lg bg-orange-600 text-white text-sm font-medium hover:bg-orange-700"
          >
            Finish anyway (partial)
          </button>
          <p className="text-xs text-slate-400 text-center max-w-xs">
            {partialUpload.failedChunks} of the recording's chunks never reached the server.
          </p>
        </div>
      )}

      {recordState === 'processing' && (
        <p className="text-slate-500 text-sm text-center">
          Transcribing and cleaning up your recording…
        </p>
      )}

      {recordState === 'idle' && !lastTranscript && (
        <p className="text-slate-400 text-xs text-center max-w-xs">
          Tap the button to start recording. Tap again to stop and get your transcript.
        </p>
      )}

      {lastTranscript && (
        <div className="w-full space-y-2">
          <p className="text-xs text-slate-400 font-semibold uppercase tracking-wider">
            Latest transcript
          </p>
          <TranscriptCard transcript={lastTranscript} />
        </div>
      )}
    </div>
  )
}

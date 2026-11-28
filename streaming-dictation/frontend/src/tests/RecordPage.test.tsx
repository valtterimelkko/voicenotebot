import { render, screen, waitFor, act, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { RecordPage } from '../pages/RecordPage'
import type { Transcript } from '../api/client'

/**
 * Finding #7: a failed chunk upload was swallowed by `.catch(console.warn)`, the page then finished normally and
 * the backend transcribed incomplete audio — a silently truncated dictation.
 */

vi.mock('../api/client', () => ({
  api: {
    getSettings: vi.fn(),
    warmup: vi.fn(),
    startRecording: vi.fn(),
    streamChunk: vi.fn(),
    finishRecording: vi.fn()
  }
}))

import { api } from '../api/client'

const transcript: Transcript = {
  id: 'rec-1',
  created_at: '2026-11-28T10:00:00Z',
  expires_at: '2026-12-12T10:00:00Z',
  preview_text: 'hello',
  raw_text: 'hello',
  cleaned_text: 'Hello.',
  cleanup_model: 'google/gemma-4-26b-a4b-it',
  stt_model: 'grok-voice-transcribe-2.0',
  used_fallback: 0,
  duration_ms: 1200,
  status: 'completed'
}

/** A MediaRecorder stand-in: one chunk at start and one on stop, enough to drive the upload chain. */
class FakeMediaRecorder {
  static isTypeSupported = () => true
  ondataavailable: ((event: { data: { size: number; arrayBuffer: () => Promise<ArrayBuffer> } }) => void) | null = null
  private stopListeners: Array<() => void> = []

  constructor(_stream: unknown, _options?: unknown) {}

  start(): void {
    this.emitChunk()
  }

  stop(): void {
    this.emitChunk()
    for (const listener of this.stopListeners) listener()
  }

  addEventListener(type: string, listener: () => void): void {
    if (type === 'stop') this.stopListeners.push(listener)
  }

  private emitChunk(): void {
    this.ondataavailable?.({
      data: { size: 8, arrayBuffer: async () => new ArrayBuffer(8) }
    })
  }
}

const mediaRecorderInstances: FakeMediaRecorder[] = []

beforeEach(() => {
  vi.clearAllMocks()
  mediaRecorderInstances.length = 0
  vi.mocked(api.getSettings).mockResolvedValue({
    default_cleanup_model: 'google/gemma-4-26b-a4b-it',
    retention_days: 14,
    stt_vocabulary: '',
    stt_language: 'en',
    effective_cleanup_model: 'google/gemma-4-26b-a4b-it',
    cleanup_provider: 'openrouter',
    stt_model: 'grok-voice-transcribe-2.0'
  })
  vi.mocked(api.warmup).mockResolvedValue({ ok: true })
  vi.mocked(api.startRecording).mockResolvedValue({ id: 'rec-1' })
  vi.mocked(api.streamChunk).mockResolvedValue(undefined)
  vi.mocked(api.finishRecording).mockResolvedValue(transcript)

  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] })
    }
  })
  vi.stubGlobal(
    'MediaRecorder',
    class extends FakeMediaRecorder {
      constructor(stream: unknown, options?: unknown) {
        super(stream, options)
        mediaRecorderInstances.push(this)
      }
    }
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function recordAndStop(): Promise<void> {
  render(<RecordPage />)
  const start = await screen.findByRole('button', { name: /start recording/i })
  await act(async () => {
    fireEvent.click(start)
  })
  const stop = await screen.findByRole('button', { name: /stop recording/i })
  await act(async () => {
    fireEvent.click(stop)
  })
}

describe('RecordPage chunk upload integrity', () => {
  it('finishes normally when every chunk uploads', async () => {
    await recordAndStop()

    await waitFor(() => expect(api.finishRecording).toHaveBeenCalledWith('rec-1'))
    expect(screen.queryByText(/could not be uploaded/i)).not.toBeInTheDocument()
  })

  it('retries a transient upload failure instead of losing the chunk', async () => {
    vi.mocked(api.streamChunk)
      .mockRejectedValueOnce(new Error('HTTP 502'))
      .mockResolvedValue(undefined)

    await recordAndStop()

    await waitFor(() => expect(api.finishRecording).toHaveBeenCalledWith('rec-1'))
    expect(vi.mocked(api.streamChunk).mock.calls.length).toBeGreaterThan(2)
  })

  it('does not finish silently when chunks are still missing, and says so', async () => {
    vi.mocked(api.streamChunk).mockRejectedValue(new Error('HTTP 502'))

    await recordAndStop()

    await waitFor(() => expect(screen.getByText(/could not be uploaded/i)).toBeInTheDocument())
    expect(api.finishRecording).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /finish anyway/i })).toBeInTheDocument()
  })

  it('finishes only after the user explicitly confirms a partial transcript', async () => {
    vi.mocked(api.streamChunk).mockRejectedValue(new Error('HTTP 502'))

    await recordAndStop()

    const confirm = await screen.findByRole('button', { name: /finish anyway/i })
    await act(async () => {
      fireEvent.click(confirm)
    })

    await waitFor(() => expect(api.finishRecording).toHaveBeenCalledWith('rec-1'))
  })
})

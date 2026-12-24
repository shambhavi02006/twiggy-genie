import { useRef, useState } from 'react'

const Recognition = (globalThis as any).SpeechRecognition ?? (globalThis as any).webkitSpeechRecognition
export const canListen = !!Recognition

/** Speech in through the browser's recogniser. en-IN copes well with Hinglish. */
export function useListening(onText: (text: string, final: boolean) => void, onError: (m: string) => void) {
  const [listening, setListening] = useState(false)
  const ref = useRef<any>(null)
  const toggle = () => {
    if (listening) return ref.current?.stop()
    speechSynthesis.cancel()
    const rec = (ref.current = new Recognition())
    rec.lang = 'en-IN'
    rec.interimResults = true
    rec.onresult = (e: any) => {
      const all = [...e.results]
      onText(all.map((r) => r[0].transcript).join(''), all.every((r) => r.isFinal))
    }
    rec.onerror = (e: any) => { if (e.error !== 'aborted' && e.error !== 'no-speech') onError(e.error === 'not-allowed' ? 'Allow microphone access to talk to Genie.' : 'Could not hear that. Try again.') }
    rec.onend = () => setListening(false)
    rec.start()
    setListening(true)
  }
  return { listening, toggle }
}

export function speak(text: string) {
  speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(text.replace(/[*_#`]/g, '').replace(/₹\s?/g, 'rupees '))
  u.lang = /[\u0900-\u097F]/.test(text) ? 'hi-IN' : 'en-IN'
  speechSynthesis.speak(u)
}

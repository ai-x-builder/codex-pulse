import { useEffect, useRef, useState } from 'react'
import { observe, type Feed } from '../feed'

export function usePulse(onDispose: () => void) {
  const [state, render] = useState<Feed>({ paused: false })
  const controls = useRef<ReturnType<typeof observe> | null>(null)
  useEffect(() => {
    controls.current = observe(render, onDispose)
    return controls.current.close
  }, [onDispose])

  return { ...state, pause: (paused: boolean) => controls.current?.pause(paused) }
}

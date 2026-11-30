import { abortError } from "./async.mjs"

function normalizeLimit(value) {
  const parsedLimit = Number(value)
  return Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 1000) : 1
}

export function createLimiter(initial = 1) {
  let limit = normalizeLimit(initial)
  let active = 0
  const waiters = []

  function makeRelease() {
    let released = false
    return () => {
      if (released) return
      released = true
      active = Math.max(0, active - 1)
      pump()
    }
  }

  function pump() {
    while (active < limit && waiters.length) {
      const waiter = waiters.shift()
      active += 1
      waiter.grant()
    }
  }

  return {
    get limit() {
      return limit
    },
    get active() {
      return active
    },
    get pending() {
      return waiters.length
    },
    setLimit(value) {
      const next = normalizeLimit(value)
      if (next === limit) return
      limit = next
      pump()
    },
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(abortError())
      if (active < limit) {
        active += 1
        return Promise.resolve(makeRelease())
      }
      return new Promise((resolve, reject) => {
        const waiter = {
          aborted: false,
          onAbort: null,
          grant: () => {
            signal?.removeEventListener?.("abort", waiter.onAbort)
            resolve(makeRelease())
          },
        }
        waiter.onAbort = () => {
          if (waiter.aborted) return
          waiter.aborted = true
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          reject(abortError())
        }
        signal?.addEventListener?.("abort", waiter.onAbort, { once: true })
        waiters.push(waiter)
      })
    },
  }
}

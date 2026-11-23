// 取消与等待共用语义：网络、闸门、浏览器登录都用同一套 AbortError。

export function abortError(message = "请求已取消") {
  return Object.assign(new Error(message), { name: "AbortError" })
}

/** 只取消当前等待者，不取消共享 single-flight 任务本身。 */
export function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : abortError())
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : abortError())
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

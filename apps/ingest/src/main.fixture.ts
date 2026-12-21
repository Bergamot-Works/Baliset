// Test-only entry: the real service plus a crash on demand.
import "./main"

const marker = "secret-marker"

process.on("SIGUSR2", function throwError() {
  throw new Error(`${marker}\n    at ${marker} (evil.ts:1:1)`)
})

process.on("SIGHUP", function rejectPromise() {
  void Promise.reject(new Error(`${marker}\n    at ${marker} (evil.ts:1:1)`))
})

/** Browser-level cookie access, without attaching a debugger to login pages. */
import { spawn, type ChildProcess } from 'node:child_process'
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { Readable, Writable } from 'node:stream'
import { BrowserCleanup } from './browser-cleanup.ts'

export interface LoginCookie {
  name: string
  value: string
  domain: string
  path: string
}

export interface LoginBrowser {
  readonly cleanupPending?: boolean
  cookies(): Promise<readonly LoginCookie[]>
  /** Evaluate an expression in the page and return its JSON result. */
  evaluate<T = unknown>(expression: string): Promise<T>
  isClosed(): Promise<boolean>
  close(): Promise<void>
}

/** A failed launch can still own a browser/profile that needs another cleanup attempt. */
export class LoginBrowserLaunchError extends Error {
  constructor(readonly browser: LoginBrowser) { super('登录浏览器启动失败且清理尚未完成') }
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** Null-delimited CDP pipe. Only browser-level methods are sent by the login flow. */
export class BrowserPipe {
  private sequence = 0
  private buffer = ''
  private decoder = new StringDecoder('utf8')
  private pending = new Map<number, Pending>()
  private failure: Error | undefined

  constructor(private readonly input: Writable, output: Readable) {
    output.on('data', (chunk: Buffer) => {
      this.buffer += this.decoder.write(chunk)
      let end: number
      while ((end = this.buffer.indexOf('\0')) !== -1) {
        const json = this.buffer.slice(0, end)
        this.buffer = this.buffer.slice(end + 1)
        try {
          const message = JSON.parse(json) as { id?: number; result?: unknown; error?: unknown }
          if (message.id === undefined) continue
          const request = this.pending.get(message.id)
          if (request === undefined) continue
          this.pending.delete(message.id)
          clearTimeout(request.timer)
          if (message.error) request.reject(new Error('浏览器未能完成登录会话操作'))
          else request.resolve(message.result)
        } catch { this.dispose(new Error('浏览器通信响应无效')) }
      }
    })
    output.on('end', () => this.dispose())
    output.on('error', () => this.dispose())
    input.on('error', () => this.dispose())
  }

  /** Send one CDP command, optionally on a flat session. */
  send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.failure) return Promise.reject(this.failure)
    return new Promise<T>((resolve, reject) => {
      const id = ++this.sequence
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('浏览器通信超时'))
      }, 10_000)
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer })
      const message = sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }
      this.input.write(JSON.stringify(message) + '\0', error => {
        if (error) this.dispose(new Error('浏览器通信已断开'))
      })
    })
  }

  dispose(error = new Error('登录窗口已关闭')): void {
    this.failure ??= error
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(this.failure)
    }
    this.pending.clear()
  }
}

function browserCandidates(): string[] {
  if (process.platform === 'win32') {
    const roots = [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]
      .filter((root): root is string => Boolean(root))
    return ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe',
      'Microsoft/Edge Beta/Application/msedge.exe', 'Google/Chrome Beta/Application/chrome.exe']
      .flatMap(relative => roots.map(root => join(root, relative)))
  }
  if (process.platform === 'darwin') return [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
  return ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']
}

/** Launch an isolated, visible browser. Its profile is deleted after this run. */
export async function launchLoginBrowser(url: string): Promise<LoginBrowser> {
  return launchVisible(url)
}

async function launchVisible(url: string): Promise<LoginBrowser> {
  let installed = false
  for (const executable of browserCandidates()) {
    try { await access(executable) } catch { continue }
    installed = true
    try { return await launchExecutable(executable, url, { visible: true }) } catch (error) {
      if (error instanceof LoginBrowserLaunchError) throw error
      // Try the next browser only after the failed launch has been cleaned up.
    }
  }
  if (installed) throw new Error('无法启动登录浏览器，请检查浏览器是否被系统策略阻止')
  throw new Error('未检测到已安装的浏览器，请安装 Microsoft Edge 或 Google Chrome')
}

/**
 * Launch a **windowless** browser on the persistent profile, so a previously
 * completed login can be reused without another QR scan.
 *
 * The profile is deliberately kept on disk: the vendor page regenerates its
 * `v` cookie on every load, so reusing the profile yields a fresh, valid token
 * from an already-authenticated session. A window is not shown because the
 * caller only needs the cookies, not user interaction.
 */
export async function launchSilentBrowser(url: string, profileDir: string): Promise<LoginBrowser> {
  let installed = false
  let lastError: unknown
  for (const executable of browserCandidates()) {
    try { await access(executable) } catch { continue }
    installed = true
    try { return await launchExecutable(executable, url, { visible: false, profileDir }) } catch (error) {
      if (error instanceof LoginBrowserLaunchError) throw error
      lastError = error
    }
  }
  if (installed) {
    const detail = lastError instanceof Error ? `：${lastError.message}` : ''
    throw new Error(`无法启动浏览器，请检查浏览器是否被系统策略阻止${detail}`)
  }
  throw new Error('未检测到已安装的浏览器，请安装 Microsoft Edge 或 Google Chrome')
}

interface LaunchOptions {
  /** When false, no window is shown and the profile is retained. */
  visible: boolean
  /** Persistent profile directory; only used when `visible` is false. */
  profileDir?: string
}

async function launchExecutable(executable: string, url: string, options: LaunchOptions): Promise<LoginBrowser> {
  // A visible login run owns a throwaway profile that is deleted afterwards; a
  // silent run reuses a persistent profile so the stored session survives.
  const profile = options.visible
    ? await mkdtemp(join(tmpdir(), 'dsh-ths-login-'))
    : options.profileDir!
  if (!options.visible) await mkdir(profile, { recursive: true })
  let child: ChildProcess | undefined
  let pipe: BrowserPipe | undefined
  let exited = false
  let done!: () => void
  const exit = new Promise<void>(resolve => {
    done = (): void => { exited = true; pipe?.dispose(); resolve() }
  })
  // Own the profile before starting any operation that can fail during launch.
  const cleanup = new BrowserCleanup({
    exit,
    requestClose: async () => {
      if (pipe) await pipe.send('Browser.close')
      else child?.kill() // Pipe setup failed; terminate the process and wait for exit.
    },
    kill: () => { child?.kill() },
    dispose: () => pipe?.dispose(),
    // A throwaway profile is removed; the persistent one is deliberately kept
    // so the next silent run can reuse the stored session.
    removeProfile: options.visible
      ? () => rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
      : async () => {},
  })
  const getPipe = (): BrowserPipe => {
    if (!pipe) throw new Error('登录浏览器通信尚未建立')
    return pipe
  }
  /** Flat session attached to the page target; re-attached when the page is replaced. */
  let session: string | undefined
  const browser: LoginBrowser = {
    get cleanupPending() { return cleanup.pending },
    cookies: async () => (await getPipe().send<{ cookies: LoginCookie[] }>('Storage.getCookies')).cookies,
    /**
     * Run an expression in the page's main world and return its value.
     *
     * `awaitPromise` and `returnByValue` are both required: the vendor page's
     * own network stack is reached through a page-scoped `fetch`, which is a
     * promise whose result must be serialised back over the pipe.
     */
    evaluate: async <T,>(expression: string): Promise<T> => {
      const attach = async (): Promise<string> => {
        const { targetInfos } = await getPipe().send<{ targetInfos: { type: string; targetId: string }[] }>('Target.getTargets')
        const page = targetInfos.find(target => target.type === 'page')
        if (!page) throw new Error('登录浏览器中没有可用页面')
        const { sessionId } = await getPipe().send<{ sessionId: string }>('Target.attachToTarget', { targetId: page.targetId, flatten: true })
        return sessionId
      }
      const run = async (sessionId: string) => getPipe().send<{
        result: { value?: T }
        exceptionDetails?: { text?: string }
      }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
      session ??= await attach()
      let outcome
      try {
        outcome = await run(session)
      } catch {
        // A replaced page invalidates the session; re-attach once and retry.
        session = await attach()
        outcome = await run(session)
      }
      if (outcome.exceptionDetails) throw new Error(outcome.exceptionDetails.text ?? '页面执行失败')
      return outcome.result.value as T
    },
    isClosed: async () => {
      if (exited) return true
      const { targetInfos } = await getPipe().send<{ targetInfos: { type: string }[] }>('Target.getTargets')
      return !targetInfos.some(target => target.type === 'page')
    },
    close: () => cleanup.close(),
  }
  try {
    // A silent run is fully off-screen: `--headless=new` renders the page (so
    // the vendor script can build its canvas fingerprint and write `v`) without
    // ever creating a visible window. The window-position flags are kept for
    // the visible login run only, where they must not interfere.
    const flags = [
      `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--no-first-run',
      '--no-default-browser-check', '--no-startup-window', '--disable-background-mode',
      '--disable-blink-features=AutomationControlled',
    ]
    if (!options.visible) {
      flags.push('--headless=new', '--disable-gpu', '--hide-scrollbars', '--mute-audio')
    }
    child = spawn(executable, flags, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: !options.visible })
    child.once('exit', done)
    child.on('error', () => {
      // A failed kill also emits error; it does not mean an existing process exited.
      if (child?.pid === undefined) done()
    })
    pipe = new BrowserPipe(child.stdio[3] as Writable, child.stdio[4] as Readable)
    await pipe.send('Target.createTarget', { url, newWindow: true })
    return browser
  } catch (error) {
    // A synchronous spawn failure leaves no process to wait for.
    if (!child) done()
    try { await browser.close() } catch { throw new LoginBrowserLaunchError(browser) }
    throw error
  }
}

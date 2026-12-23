/**
 * One complete `vscode` stub for every test that needs the editor module.
 *
 * ── WHY A SHARED STUB, AND WHY IT MUST BE COMPLETE ─────────────────────────────
 *
 * `mock.module('vscode', …)` is PROCESS-GLOBAL and last-registration-wins. Bun loads
 * every test file's module graph — running each file's top-level code — before it runs
 * ANY test. So a partial mock registered by file A is what file B's tests actually see,
 * and whichever file registers last overwrites the rest.
 *
 * That made the suite ORDER-DEPENDENT: `vscodeReviewPathResolution.test.ts` passed alone
 * and failed whenever another file registered a `vscode` stub without `Uri`/`EventEmitter`
 * (the module had already bound the incomplete object). Every file therefore registers
 * this SAME complete object, so the winner's shape is identical and ordering stops
 * mattering. Per-file BEHAVIOUR is varied through the recorders below, in that file's own
 * tests, which run in the right file's context.
 *
 * The surface covers every member `src/vscode/**` touches; a member added there without a
 * stub here fails loudly as "undefined is not a function", never as a silent no-op.
 *
 * Not a `.test.ts`, so Bun never collects it as a suite.
 */
import { mock } from 'bun:test'

/** A `vscode.Uri`-shaped value: the fields the extension actually reads. */
export class StubUri {
  /**
   * `raw` is set only by `parse`, and makes `toString` return the original string
   * verbatim. Real `Uri.parse(s).toString()` round-trips, and a test that asserts on the
   * URI handed to `env.openExternal` depends on that: normalising here would rewrite the
   * value under assertion.
   */
  constructor(
    public readonly fsPath: string,
    public readonly scheme: string = 'file',
    private readonly raw?: string,
  ) {}
  get path(): string {
    return this.fsPath
  }
  get query(): string {
    return this.raw?.includes('?') ? this.raw.slice(this.raw.indexOf('?') + 1) : ''
  }
  with(changed: { scheme?: string; path?: string } = {}): StubUri {
    return new StubUri(changed.path ?? this.fsPath, changed.scheme ?? this.scheme)
  }
  toString(): string {
    if (this.raw !== undefined) return this.raw
    return this.scheme === 'file' ? `file://${this.fsPath}` : this.fsPath
  }
  static file(filePath: string): StubUri {
    return new StubUri(filePath)
  }
  static joinPath(base: { fsPath: string; scheme?: string }, ...segments: string[]): StubUri {
    const joined = [base.fsPath.replace(/\/+$/, ''), ...segments].join('/')
    return new StubUri(joined, base.scheme ?? 'file')
  }
  static parse(value: string): StubUri {
    return new StubUri(value.replace(/^file:\/\//, '').split('?')[0] ?? value, 'file', value)
  }
}

/** A disposable that does nothing. */
function disposable(): { dispose(): void } {
  return { dispose() {} }
}

/** `vscode.EventEmitter`, enough to subscribe and fire. */
export class StubEventEmitter<T = unknown> {
  private readonly listeners = new Set<(event: T) => void>()
  readonly event = (listener: (event: T) => void): { dispose(): void } => {
    this.listeners.add(listener)
    return { dispose: () => this.listeners.delete(listener) }
  }
  fire(event: T): void {
    for (const listener of [...this.listeners]) listener(event)
  }
  dispose(): void {
    this.listeners.clear()
  }
}

/**
 * Overridable behaviour, for files that must SPY on a call.
 *
 * The stub itself must be identical everywhere (see the header), so behaviour that a
 * test asserts on is indirected through here and reassigned in that file's own
 * `beforeAll`. The stub reads these at CALL time, so whichever file is running decides.
 */
export const spies = {
  openExternal: (url: string): Promise<boolean> => Promise.resolve(true),
  writeText: (_text: string): Promise<void> => Promise.resolve(),
}

/** `commands.executeCommand` calls, newest last. Reset with `.length = 0`. */
export const commandCalls: Array<{ command: string; args: unknown[] }> = []

/** `window.showTextDocument` calls, newest last. Reset with `.length = 0`. */
export const openCalls: Array<{
  uri: unknown
  options: { viewColumn?: number; preview?: boolean } | undefined
}> = []

/**
 * The panel `window.createWebviewPanel` returns.
 *
 * A single field rather than a per-file registration, because only one file's
 * registration survives — this way that file can still install its panel.
 */
export let currentPanel: unknown = null

export function usePanel(panel: unknown): void {
  currentPanel = panel
}

/** Resolved configuration values, keyed `section.key`. Tests may set entries. */
export const configuration = new Map<string, unknown>()

/** Workspace folders `workspace.workspaceFolders` reports. Tests may reassign. */
export let workspaceFolders: Array<{ uri: StubUri; name: string; index: number }> = []

export function useWorkspaceFolders(...folders: string[]): void {
  workspaceFolders = folders.map((fsPath, index) => ({
    uri: new StubUri(fsPath),
    name: fsPath.split('/').filter(Boolean).pop() ?? fsPath,
    index,
  }))
}

/** The members the extension reads off a `workspace` object. */
function stubWorkspace() {
  return {
    get workspaceFolders() {
      return workspaceFolders.length > 0 ? workspaceFolders : undefined
    },
    getConfiguration: (section?: string) => ({
      get: <T>(key: string, fallback?: T): T | undefined =>
        (configuration.has(`${section ?? ''}.${key}`)
          ? (configuration.get(`${section ?? ''}.${key}`) as T)
          : fallback),
      has: (key: string) => configuration.has(`${section ?? ''}.${key}`),
      update: async (key: string, value: unknown) => {
        configuration.set(`${section ?? ''}.${key}`, value)
      },
      inspect: () => undefined,
    }),
    asRelativePath: (value: string | StubUri) => (typeof value === 'string' ? value : value.fsPath),
    findFiles: async () => [],
    openTextDocument: async (value: unknown) => ({ uri: value, getText: () => '' }),
    onDidChangeConfiguration: () => disposable(),
    onDidChangeTextDocument: () => disposable(),
    onDidCloseTextDocument: () => disposable(),
    registerTextDocumentContentProvider: () => disposable(),
    getWorkspaceFolder: () => workspaceFolders[0],
    fs: {
      readFile: async () => new Uint8Array(),
      writeFile: async () => undefined,
      stat: async () => ({ type: 1, ctime: 0, mtime: 0, size: 0 }),
      createDirectory: async () => undefined,
      delete: async () => undefined,
      readDirectory: async () => [],
    },
  }
}

/** The members the extension reads off a `window` object. */
function stubWindow() {
  return {
    activeTerminal: undefined,
    activeTextEditor: undefined,
    createStatusBarItem: () => ({
      text: '',
      tooltip: undefined,
      command: undefined,
      show() {},
      hide() {},
      dispose() {},
    }),
    createTreeView: () => ({ dispose() {} }),
    createWebviewPanel: () => currentPanel,
    registerUriHandler: () => disposable(),
    registerWebviewPanelSerializer: () => disposable(),
    registerWebviewViewProvider: () => disposable(),
    withProgress: async <T>(_options: unknown, task: (progress: unknown) => Promise<T>) =>
      task({ report() {} }),
    showErrorMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    showInputBox: async () => undefined,
    showOpenDialog: async () => undefined,
    showSaveDialog: async () => undefined,
    showQuickPick: async () => undefined,
    showWarningMessage: async () => undefined,
    showTextDocument: async (
      uri: unknown,
      options?: { viewColumn?: number; preview?: boolean },
    ) => {
      openCalls.push({ uri, options })
      return undefined
    },
    onDidChangeActiveTextEditor: () => disposable(),
    onDidChangeTextEditorSelection: () => disposable(),
    onDidChangeWindowState: () => disposable(),
  }
}

/**
 * The stub MODULE object. A function rather than a constant so the call site can stay
 * hoist-safe: `mock.module('vscode', buildVscodeStub)` is evaluated when the mock is
 * applied, and every call produces the same shape (see the header for why that matters).
 */
export function buildVscodeStub(): Record<string, unknown> {
  return {
    Uri: StubUri,
    EventEmitter: StubEventEmitter,
    Disposable: class {
      dispose() {}
    },
    ThemeIcon: class {
      constructor(readonly id: string) {}
    },
    ThemeColor: class {
      constructor(readonly id: string) {}
    },
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    window: stubWindow(),
    commands: {
      executeCommand: async (command: string, ...args: unknown[]) => {
        commandCalls.push({ command, args })
        return undefined
      },
      registerCommand: () => disposable(),
      getCommands: async () => [],
    },
    env: {
      appName: 'Visual Studio Code',
      appRoot: '/stub/app',
      asExternalUri: async (uri: unknown) => uri,
      openExternal: (url: string) => spies.openExternal(url),
      clipboard: {
        readText: async () => '',
        writeText: (text: string) => spies.writeText(text),
      },
    },
    workspace: stubWorkspace(),
    authentication: {
      getSession: async () => undefined,
      registerAuthenticationProvider: () => disposable(),
    },
    languages: {
      getDiagnostics: () => [],
      createDiagnosticCollection: () => ({ set() {}, delete() {}, dispose() {} }),
    },
  }
}

/**
 * Install the stub for this test file.
 *
 * Call it at the TOP of a file, before any dynamic `import()` of a module that reads
 * `vscode` — a static import is hoisted above the call and would bind the real (unresolvable)
 * module first.
 */
export function installVscodeStub(): void {
  mock.module('vscode', buildVscodeStub)
}

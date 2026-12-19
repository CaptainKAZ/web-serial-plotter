/**
 * Minimal local type declarations for the `vscode` runtime module.
 * Allows strict TypeScript compilation without installing `@types/vscode`.
 * At runtime, `vscode` is marked external and supplied by VS Code Desktop/Web host.
 */
declare module 'vscode' {
  export interface Disposable {
    dispose(): unknown;
  }

  export interface Event<T> {
    (listener: (e: T) => unknown, thisArgs?: unknown, disposables?: Disposable[]): Disposable;
  }

  export interface CancellationToken {
    readonly isCancellationRequested: boolean;
    readonly onCancellationRequested: Event<void>;
  }

  export enum ViewColumn {
    Active = -1,
    Beside = -2,
    One = 1,
    Two = 2,
    Three = 3,
  }

  export enum ColorThemeKind {
    Light = 1,
    Dark = 2,
    HighContrast = 3,
    HighContrastLight = 4,
  }

  export interface ColorTheme {
    readonly kind: ColorThemeKind;
  }

  export enum TreeItemCollapsibleState {
    None = 0,
    Collapsed = 1,
    Expanded = 2,
  }

  export class ThemeIcon {
    readonly id: string;
    constructor(id: string);
  }

  export interface Command {
    title: string;
    command: string;
    tooltip?: string;
    arguments?: unknown[];
  }

  export class TreeItem {
    label?: string;
    description?: string;
    tooltip?: string;
    iconPath?: ThemeIcon;
    command?: Command;
    contextValue?: string;
    collapsibleState?: TreeItemCollapsibleState;
    constructor(label: string, collapsibleState?: TreeItemCollapsibleState);
  }

  export interface TreeDataProvider<T> {
    readonly onDidChangeTreeData?: Event<T | undefined | null | void>;
    getTreeItem(element: T): TreeItem | Promise<TreeItem>;
    getChildren(element?: T): T[] | undefined | null | Promise<T[] | undefined | null>;
  }

  export class Uri {
    readonly scheme: string;
    readonly authority: string;
    readonly path: string;
    readonly fsPath: string;
    toString(skipEncoding?: boolean): string;
    static joinPath(base: Uri, ...pathSegments: string[]): Uri;
    static file(path: string): Uri;
    static parse(value: string, strict?: boolean): Uri;
  }

  export interface WebviewOptions {
    readonly enableScripts?: boolean;
    readonly enableCommandUris?: boolean;
    readonly localResourceRoots?: readonly Uri[];
  }

  export interface WebviewPanelOptions {
    readonly enableFindWidget?: boolean;
    readonly retainContextWhenHidden?: boolean;
  }

  export interface Webview {
    options: WebviewOptions;
    html: string;
    readonly cspSource: string;
    readonly onDidReceiveMessage: Event<unknown>;
    postMessage(message: unknown): Promise<boolean>;
    asWebviewUri(localResource: Uri): Uri;
  }

  export interface WebviewPanel {
    readonly viewType: string;
    title: string;
    readonly webview: Webview;
    readonly viewColumn?: ViewColumn;
    readonly active: boolean;
    readonly visible: boolean;
    readonly onDidDispose: Event<void>;
    readonly onDidChangeViewState: Event<{ readonly webviewPanel: WebviewPanel }>;
    reveal(viewColumn?: ViewColumn, preserveFocus?: boolean): void;
    dispose(): void;
  }

  export interface WebviewView {
    readonly viewType: string;
    readonly webview: Webview;
    readonly visible: boolean;
    title?: string;
    description?: string;
    readonly onDidDispose: Event<void>;
    readonly onDidChangeVisibility: Event<void>;
    show(preserveFocus?: boolean): void;
  }

  export interface WebviewViewResolveContext<T = unknown> {
    readonly state: T | undefined;
  }

  export interface WebviewViewProvider {
    resolveWebviewView(
      webviewView: WebviewView,
      context: WebviewViewResolveContext,
      token: CancellationToken
    ): Thenable<void> | void;
  }

  export interface OpenDialogOptions {
    canSelectFiles?: boolean;
    canSelectFolders?: boolean;
    canSelectMany?: boolean;
    openLabel?: string;
    title?: string;
    filters?: Record<string, string[]>;
  }

  export interface SaveDialogOptions {
    defaultUri?: Uri;
    saveLabel?: string;
    title?: string;
    filters?: Record<string, string[]>;
  }

  export interface FileSystem {
    stat(uri: Uri): Promise<unknown>;
    readFile(uri: Uri): Promise<Uint8Array>;
    writeFile(uri: Uri, content: Uint8Array): Promise<void>;
  }

  export interface ExtensionContext {
    readonly subscriptions: Disposable[];
    readonly extensionUri: Uri;
    readonly extensionMode: number;
  }

  export namespace window {
    const activeColorTheme: ColorTheme;
    const onDidChangeActiveColorTheme: Event<ColorTheme>;
    function createWebviewPanel(
      viewType: string,
      title: string,
      showOptions: ViewColumn | { viewColumn: ViewColumn; preserveFocus?: boolean },
      options?: WebviewPanelOptions & WebviewOptions
    ): WebviewPanel;
    function registerWebviewViewProvider(
      viewId: string,
      provider: WebviewViewProvider,
      options?: { webviewOptions?: { retainContextWhenHidden?: boolean } }
    ): Disposable;
    function registerTreeDataProvider<T>(viewId: string, treeDataProvider: TreeDataProvider<T>): Disposable;
    function showOpenDialog(options?: OpenDialogOptions): Promise<Uri[] | undefined>;
    function showSaveDialog(options?: SaveDialogOptions): Promise<Uri | undefined>;
    function showInformationMessage(message: string, ...items: string[]): Promise<string | undefined>;
    function showWarningMessage(message: string, ...items: string[]): Promise<string | undefined>;
    function showErrorMessage(message: string, ...items: string[]): Promise<string | undefined>;
  }

  export namespace workspace {
    const fs: FileSystem;
  }

  export namespace commands {
    function registerCommand(
      command: string,
      callback: (...args: unknown[]) => unknown,
      thisArg?: unknown
    ): Disposable;
    function executeCommand<T = unknown>(command: string, ...rest: unknown[]): Promise<T>;
  }

  export enum UIKind {
    Desktop = 1,
    Web = 2,
  }

  export namespace env {
    const uiKind: UIKind;
  }
}

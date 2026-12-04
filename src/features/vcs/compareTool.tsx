/**
 * The Compare tool window: branch, revision, path and worktree comparisons live
 * in the left sidebar as closable tabs alongside Commit, with a stripe badge,
 * Jump to Source, Swap Sides, view options, optional split diff preview and
 * synced editor diff tabs.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { create } from "zustand";
import { writeClipboardText } from "@/platform/clipboard";
import { tx, useI18n } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { basename, dirname } from "@/platform/project";
import {
  EmptyState,
  Icon,
  IconButton,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  Tree,
  fileIconName,
  lazyComponent,
  showContextMenu,
  tooltipAttrs,
  type MenuItem,
  type TreeHandle,
  T,
} from "@/ui";
import {
  maybeEditorService,
  notifications,
  registerToolWindow,
  type EditorInput,
  type OpenEditorTab,
} from "@/workbench/contributions";
import { hideToolWindow, showToolWindow, useToolWindowLayout } from "@/workbench/toolwindows/store";
import { COMBINED_DIFF_KIND, type CombinedDiffData } from "./allInOneDiff";
import { ComparisonNotices, renderWorktreeFileIcon } from "./ComparisonNotices";
import { displayPath } from "./compareData";
import {
  buildComparisonTree,
  clearComparisonCache,
  comparisonDiffData,
  comparisonRevisionFiles,
  useComparisonResult,
  type ComparisonFile,
  type Revision,
  type ScopedComparison,
} from "./comparisonModel";
import { chainedDiff } from "./ComparisonTree";
import { combinedDiffInput, DIFF_KIND, diffInput, openVcsDiff, withChain, type DiffData } from "./diffInput";
import { useDiffSource } from "./diffSource";
import { dirKeys, type FileTreeNode } from "./fileTree";
import { filesUnder, getFilesFromRevision } from "./logChanges";
import { KIND_COLOR, KIND_LABEL, fileCount } from "./model";
import { repositoryPath } from "./repositoryPaths";
import { currentRepo, currentRepoRoot, repoName } from "./store";
import styles from "./CompareTool.module.css";

const DiffEditor = lazyComponent(() => import("./DiffEditor").then((m) => m.DiffEditor));

export interface CompareToolOptions {
  scope?: ScopedComparison;
  repo?: string | null;
}

export interface CompareTab {
  id: number;
  from: Revision;
  to: Revision | null;
  repositories?: readonly string[];
  scope?: ScopedComparison;
  repo?: string | null;
  swapped: boolean;
  current: ComparisonFile | null;
  fileCount: number | null;
  refreshTick: number;
}

interface CompareToolState {
  tabs: CompareTab[];
  activeId: number | null;
  /** Active tab mirror fields kept in sync with `tabs` and `activeId`. */
  target: CompareTab | null;
  fileCount: number | null;
  swapped: boolean;
  current: ComparisonFile | null;
  groupByDir: boolean;
  groupByRepo: boolean;
  showPreview: boolean;
  show: (from: Revision, to: Revision | null, repositories?: readonly string[], options?: CompareToolOptions) => void;
  selectTab: (id: number) => void;
  closeTab: (id: number) => void;
  closeOtherTabs: (id: number) => void;
  close: () => void;
  setTabFileCount: (id: number, count: number | null) => void;
  setFileCount: (count: number | null) => void;
  toggleTabSwapped: (id: number) => void;
  toggleSwapped: () => void;
  setGroupByDir: (groupByDir: boolean) => void;
  setGroupByRepo: (groupByRepo: boolean) => void;
  setShowPreview: (showPreview: boolean) => void;
  selectForTab: (id: number, file: ComparisonFile | null) => void;
  select: (file: ComparisonFile | null) => void;
  refreshTab: (id: number) => void;
}

let nextTabId = 1;

function syncActive(tabs: CompareTab[], activeId: number | null) {
  const target = (activeId === null ? null : tabs.find((t) => t.id === activeId)) ?? tabs.at(-1) ?? null;
  return {
    tabs,
    activeId: target?.id ?? null,
    target,
    fileCount: target?.fileCount ?? null,
    swapped: target?.swapped ?? false,
    current: target?.current ?? null,
  };
}

function comparisonMatchKey(
  from: Revision,
  to: Revision | null,
  repositories?: readonly string[],
  options?: CompareToolOptions,
): string {
  return JSON.stringify([
    from.rev,
    to?.rev ?? null,
    options?.scope ?? null,
    repositories ?? null,
    options?.repo ?? null,
  ]);
}

function mapTab(
  tabs: readonly CompareTab[],
  id: number | null,
  updater: (tab: CompareTab) => CompareTab,
): CompareTab[] {
  if (id === null) return [...tabs];
  return tabs.map((tab) => (tab.id === id ? updater(tab) : tab));
}

export const useCompareTool = create<CompareToolState>()((set) => ({
  tabs: [],
  activeId: null,
  target: null,
  fileCount: null,
  swapped: false,
  current: null,
  groupByDir: true,
  groupByRepo: true,
  showPreview: false,
  show: (from, to, repositories, options) =>
    set((s) => {
      const wanted = comparisonMatchKey(from, to, repositories, options);
      const existing = s.tabs.find(
        (t) => comparisonMatchKey(t.from, t.to, t.repositories, { scope: t.scope, repo: t.repo }) === wanted,
      );
      if (existing) {
        const tabs = mapTab(s.tabs, existing.id, (t) => ({ ...t, refreshTick: t.refreshTick + 1 }));
        return syncActive(tabs, existing.id);
      }
      const id = nextTabId++;
      const tab: CompareTab = {
        id,
        from,
        to,
        repositories,
        scope: options?.scope,
        repo: options?.repo,
        swapped: false,
        current: null,
        fileCount: null,
        refreshTick: 0,
      };
      return syncActive([...s.tabs, tab], id);
    }),
  selectTab: (id) => set((s) => (s.tabs.some((t) => t.id === id) ? syncActive(s.tabs, id) : s)),
  closeTab: (id) =>
    set((s) => {
      const idx = s.tabs.findIndex((t) => t.id === id);
      if (idx < 0) return s;
      clearComparisonCache(id);
      const next = s.tabs.filter((t) => t.id !== id);
      if (!next.length) return syncActive([], null);
      const nextActive = s.activeId === id ? (next[Math.min(idx, next.length - 1)]?.id ?? null) : s.activeId;
      return syncActive(next, nextActive);
    }),
  closeOtherTabs: (id) =>
    set((s) => {
      const kept = s.tabs.find((t) => t.id === id);
      for (const tab of s.tabs) if (tab.id !== id) clearComparisonCache(tab.id);
      return kept ? syncActive([kept], kept.id) : s;
    }),
  close: () => {
    clearComparisonCache();
    set(syncActive([], null));
  },
  setTabFileCount: (id, fileCount) =>
    set((s) =>
      syncActive(
        mapTab(s.tabs, id, (t) => ({ ...t, fileCount })),
        s.activeId,
      ),
    ),
  setFileCount: (fileCount) =>
    set((s) =>
      syncActive(
        mapTab(s.tabs, s.activeId, (t) => ({ ...t, fileCount })),
        s.activeId,
      ),
    ),
  toggleTabSwapped: (id) =>
    set((s) =>
      syncActive(
        mapTab(s.tabs, id, (t) => ({ ...t, swapped: !t.swapped })),
        s.activeId,
      ),
    ),
  toggleSwapped: () =>
    set((s) =>
      syncActive(
        mapTab(s.tabs, s.activeId, (t) => ({ ...t, swapped: !t.swapped })),
        s.activeId,
      ),
    ),
  setGroupByDir: (groupByDir) => set({ groupByDir }),
  setGroupByRepo: (groupByRepo) => set({ groupByRepo }),
  setShowPreview: (showPreview) => set({ showPreview }),
  selectForTab: (id, current) =>
    set((s) =>
      syncActive(
        mapTab(s.tabs, id, (t) => ({ ...t, current })),
        s.activeId,
      ),
    ),
  select: (current) =>
    set((s) =>
      syncActive(
        mapTab(s.tabs, s.activeId, (t) => ({ ...t, current })),
        s.activeId,
      ),
    ),
  refreshTab: (id) =>
    set((s) =>
      syncActive(
        mapTab(s.tabs, id, (t) => ({ ...t, refreshTick: t.refreshTick + 1 })),
        s.activeId,
      ),
    ),
}));

let disposeCompareWindow: (() => void) | null = null;

function ensureCompareWindow() {
  disposeCompareWindow ??= registerToolWindow({
    id: "compare",
    title: "Compare",
    icon: "toolwindow-changes",
    anchor: "left",
    order: 2,
    tabsReplaceTitle: true,
    headerContent: CompareTabs,
    component: CompareToolWindow,
    useBadge: () => {
      const n = useCompareTool((s) => s.fileCount);
      return n && n > 0 ? n : null;
    },
  });
}

function disposeCompareWindowNow() {
  disposeCompareWindow?.();
  disposeCompareWindow = null;
}

/** Closes all comparison tabs and removes the Compare stripe window (restoring editor focus if focused). */
export function closeCompareTool() {
  hideToolWindow("compare");
  useCompareTool.getState().close();
  disposeCompareWindowNow();
}

/** Closes one comparison tab, removing the Compare sidebar when the last tab closes. */
export function closeCompareTab(id: number) {
  const remaining = useCompareTool.getState().tabs.filter((t) => t.id !== id);
  if (remaining.length === 0) {
    closeCompareTool();
    return;
  }
  useCompareTool.getState().closeTab(id);
}

/** Shows a branch, revision, path or working-tree comparison in the left Compare sidebar. */
export function showComparisonInToolWindow(
  from: Revision,
  to: Revision | null,
  options?: CompareToolOptions & { repositories?: readonly string[] },
) {
  useCompareTool.getState().show(from, to, options?.repositories, { scope: options?.scope, repo: options?.repo });
  ensureCompareWindow();
  showToolWindow("compare", true);
}

/** Worktree diff of `rev` in the sidebar's Compare tool window (no dialog). */
export function showWorktreeComparison(rev: string, label: string, repositories?: readonly string[]) {
  showComparisonInToolWindow({ rev, label }, null, { repositories });
}

export function compareTabTitle(tab: Pick<CompareTab, "from" | "to" | "swapped" | "scope">): string {
  const rawLeft = tab.from.label;
  const rawRight = tab.to ? tab.to.label : tx("Local");
  const left = tab.swapped ? rawRight : rawLeft;
  const right = tab.swapped ? rawLeft : rawRight;
  const pair = `${left} ↔ ${right}`;
  if (!tab.scope?.paths.length) return pair;
  const first = displayPath(tab.scope.paths[0] ?? "");
  const name = basename(first) || first;
  const scopeLabel = tab.scope.paths.length > 1 ? `${name} (+${tab.scope.paths.length - 1})` : name;
  return `${scopeLabel} (${pair})`;
}

export function compareTabTooltip(tab: Pick<CompareTab, "from" | "to" | "swapped" | "scope">): string {
  const rawLeft = tab.from.label;
  const rawRight = tab.to ? tab.to.label : tx("Local Working Tree");
  const left = tab.swapped ? rawRight : rawLeft;
  const right = tab.swapped ? rawLeft : rawRight;
  const pair = `${left} ↔ ${right}`;
  return tab.scope?.paths.length ? `${pair}\n${tab.scope.paths.join("\n")}` : pair;
}

/** Closable comparison tabs shown in the Compare tool window header. */
export function CompareTabs() {
  useI18n((s) => s.texts);
  const tabs = useCompareTool((s) => s.tabs);
  const activeId = useCompareTool((s) => s.activeId);
  const active = (activeId === null ? null : tabs.find((t) => t.id === activeId)) ?? tabs.at(-1);
  if (!active) return null;
  return (
    <Tabs
      variant="compact"
      className={styles.tabs}
      aria-label="Comparisons"
      panelIdPrefix="openidea-compare"
      activeId={String(active.id)}
      onSelect={(id) => useCompareTool.getState().selectTab(Number(id))}
      onClose={(id) => closeCompareTab(Number(id))}
      onContextMenu={(id, e) => {
        const tabId = Number(id);
        const tab = tabs.find((t) => t.id === tabId);
        if (!tab) return;
        showContextMenu(e, [
          { id: "close", label: "Close Tab", run: () => closeCompareTab(tab.id) },
          {
            id: "closeOthers",
            label: "Close Other Tabs",
            disabled: tabs.length < 2,
            run: () => useCompareTool.getState().closeOtherTabs(tab.id),
          },
          { id: "closeAll", label: "Close All Tabs", run: () => closeCompareTool() },
        ]);
      }}
      items={tabs.map((tab) => ({
        id: String(tab.id),
        label: compareTabTitle(tab),
        verbatim: true,
        closable: true,
        tooltip: compareTabTooltip(tab),
      }))}
    />
  );
}

const bottomLeft = (el: HTMLElement) => {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.bottom + 2 };
};

function sameComparisonFile(a: ComparisonFile, b: ComparisonFile): boolean {
  return a.root === b.root && a.path === b.path;
}

function openComparisonSwaps(
  tabs: readonly OpenEditorTab[],
  files: readonly ComparisonFile[],
  from: Revision,
  to: Revision | null,
  prevSwapped: boolean,
  nextSwapped: boolean,
): { closeKey: string; next: DiffData }[] {
  if (!files.length || !tabs.length) return [];
  const prevItems = files.map((file) => comparisonDiffData(file, from, to, prevSwapped));
  const nextItems = files.map((file) => comparisonDiffData(file, from, to, nextSwapped));
  const byKey = new Map<string, { next: DiffData; nextKey: string }>();
  for (const [index, prev] of prevItems.entries()) {
    const next = withChain(nextItems, index);
    byKey.set(diffInput(prev).key, { next, nextKey: diffInput(next).key });
  }
  const combinedPrevKey = prevItems.length >= 2 ? combinedDiffInput({ items: prevItems }).key : null;
  const combinedNextKey = nextItems.length >= 2 ? combinedDiffInput({ items: nextItems }).key : null;
  const swaps: { closeKey: string; next: DiffData }[] = [];
  // openTabs() lists the most recently active tab first; flip background tabs before the active one.
  for (const { input } of [...tabs].reverse()) {
    if (input.kind === DIFF_KIND) {
      const match = byKey.get(input.key);
      if (match && match.nextKey !== input.key) swaps.push({ closeKey: input.key, next: match.next });
    } else if (
      input.kind === COMBINED_DIFF_KIND &&
      combinedPrevKey &&
      combinedNextKey &&
      combinedNextKey !== combinedPrevKey &&
      input.key === combinedPrevKey
    ) {
      const reveal = (input.data as CombinedDiffData).reveal;
      const at = Math.max(
        0,
        nextItems.findIndex((item) => item.path === reveal),
      );
      swaps.push({ closeKey: input.key, next: withChain(nextItems, at) });
    }
  }
  return swaps;
}

function openSourceFiles(files: readonly ComparisonFile[]) {
  const open = maybeEditorService()?.openFile;
  if (!open || !files.length) return;
  if (files.length === 1) {
    void open(repositoryPath(files[0]!.root, files[0]!.path), { focus: true });
    return;
  }
  void files.reduce(
    (chain, file, i) =>
      chain.then(() =>
        Promise.resolve(open(repositoryPath(file.root, file.path), { focus: i === files.length - 1 })).catch(
          () => undefined,
        ),
      ),
    Promise.resolve(),
  );
}

export function CompareToolWindow() {
  const tabs = useCompareTool((s) => s.tabs);
  const activeId = useCompareTool((s) => s.activeId);
  const activeTab = (activeId === null ? null : tabs.find((t) => t.id === activeId)) ?? tabs.at(-1);
  if (!activeTab) return null;
  return (
    <div className={styles.root}>
      <CompareToolBody key={activeTab.id} tab={activeTab} />
    </div>
  );
}

function CompareToolBody({ tab }: { tab: CompareTab }) {
  const swapped = tab.swapped;
  const current = tab.current;
  const groupByDir = useCompareTool((s) => s.groupByDir);
  const groupByRepo = useCompareTool((s) => s.groupByRepo);
  const showPreview = useCompareTool((s) => s.showPreview);
  const setGroupByDir = useCompareTool((s) => s.setGroupByDir);
  const setGroupByRepo = useCompareTool((s) => s.setGroupByRepo);
  const setShowPreview = useCompareTool((s) => s.setShowPreview);
  const setTabFileCount = useCompareTool((s) => s.setTabFileCount);
  const toggleTabSwapped = useCompareTool((s) => s.toggleTabSwapped);
  const selectForTab = useCompareTool((s) => s.selectForTab);
  const refreshTab = useCompareTool((s) => s.refreshTab);
  const anchor = useToolWindowLayout((s) => s.placements.compare?.anchor ?? "left");

  const [repo] = useState(() => tab.repositories?.[0] ?? (tab.repo === undefined ? currentRepo() : tab.repo));
  const [root] = useState(() => repo ?? currentRepoRoot());

  const { result, files, error } = useComparisonResult({
    cacheId: tab.id,
    fromRev: tab.from.rev,
    toRev: tab.to?.rev ?? null,
    scope: tab.scope,
    repositories: tab.repositories,
    repo,
    root,
    refreshTick: tab.refreshTick,
  });

  const filesRef = useRef<readonly ComparisonFile[]>([]);
  useEffect(() => {
    filesRef.current = files ?? [];
    setTabFileCount(tab.id, files ? files.length : null);
  }, [tab.id, files, setTabFileCount]);

  const multiRepo = !!tab.scope || (tab.repositories?.length ?? 0) > 1 || (result?.repositories.length ?? 0) > 1;
  const grouped = multiRepo && groupByRepo;

  const tree = useMemo(
    () => buildComparisonTree(result, files, { grouped, groupByDir, scopePresent: !!tab.scope }),
    [result, files, grouped, groupByDir, tab.scope],
  );

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const treeRef = useRef<TreeHandle>(null);
  const treeWrapRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLButtonElement>(null);
  const [nodeToReveal, setNodeToReveal] = useState<{ key: string } | null>(null);

  const { byKey, parents, allDirs } = useMemo(() => {
    const byKey = new Map<string, FileTreeNode<ComparisonFile>>();
    const parents = new Map<string, string>();
    const walk = (nodes: readonly FileTreeNode<ComparisonFile>[], parent?: string) => {
      for (const n of nodes) {
        byKey.set(n.key, n);
        if (parent) parents.set(n.key, parent);
        if (n.children.length) walk(n.children, n.key);
      }
    };
    walk(tree);
    return { byKey, parents, allDirs: dirKeys(tree) };
  }, [tree]);

  const expanded = useMemo(() => new Set(allDirs.filter((k) => !collapsed.has(k))), [allDirs, collapsed]);

  const revealNode = useCallback(
    (node: FileTreeNode<ComparisonFile>) => {
      const ancestors = new Set<string>();
      for (let key = parents.get(node.key); key; key = parents.get(key)) ancestors.add(key);
      setCollapsed((cur) => {
        const next = new Set([...cur].filter((k) => !ancestors.has(k)));
        return next.size === cur.size ? cur : next;
      });
      setNodeToReveal({ key: node.key });
    },
    [parents],
  );

  useLayoutEffect(() => {
    if (nodeToReveal) treeRef.current?.reveal(nodeToReveal.key);
  }, [nodeToReveal]);

  const diffFor = useCallback(
    (file: ComparisonFile): DiffData => comparisonDiffData(file, tab.from, tab.to, swapped),
    [tab.from, tab.to, swapped],
  );

  const openDiffFor = useCallback(
    (file: ComparisonFile, opts?: { preview?: boolean; focus?: boolean }) => {
      const data = chainedDiff(tree, file, diffFor) ?? diffFor(file);
      const pending = opts ? openVcsDiff(data, opts) : openVcsDiff(data);
      void pending.catch((err) =>
        notifications().notify({ level: "error", title: "Could not show diff", body: String(err) }),
      );
    },
    [tree, diffFor],
  );

  const pickFile = useCallback((): ComparisonFile | undefined => {
    const all = filesUnder(tree);
    return (
      (current !== null ? all.find((f) => sameComparisonFile(f, current)) : undefined) ??
      filesUnder(tree, selected)[0] ??
      all[0]
    );
  }, [tree, current, selected]);

  useDiffSource(treeWrapRef, {
    diff: () => {
      const file = pickFile();
      return file ? (chainedDiff(tree, file, diffFor) ?? diffFor(file)) : null;
    },
    show: () => {
      const file = pickFile();
      if (file) openDiffFor(file);
    },
  });

  // Follow the active diff editor tab (e.g. F7 / Shift+F7 or clicking tabs) like CommitView.
  const followedDiff = useRef<string | null>(null);
  useEffect(() => {
    let alive = true;
    const editor = maybeEditorService();
    const followDiff = (input: EditorInput | null) => {
      if (!alive) return;
      if (input?.kind !== DIFF_KIND) {
        followedDiff.current = null;
        return;
      }
      if (input.key === followedDiff.current) return;
      const node = [...byKey.values()].find((n) => {
        if (!n.file || repositoryPath(n.file.root, n.file.path) !== input.path) return false;
        return diffInput(diffFor(n.file)).key === input.key;
      });
      if (node) {
        followedDiff.current = input.key;
        selectForTab(tab.id, node.file);
        revealNode(node);
      } else {
        followedDiff.current = null;
      }
    };
    queueMicrotask(() => followDiff(editor?.activeInput?.() ?? null));
    const unsub = editor?.onActiveInputChange?.(followDiff);
    return () => {
      alive = false;
      unsub?.();
    };
  }, [tab.id, byKey, diffFor, revealNode, selectForTab]);

  // While the active editor tab shows one of this tree's diffs, moving selection updates it live.
  const followSelection = (sel: ReadonlySet<string>, leadFile: ComparisonFile | null) => {
    if (sel.size !== 1 || !leadFile) return;
    const editor = maybeEditorService();
    const activeInput = editor?.activeInput?.();
    if (activeInput?.kind !== DIFF_KIND || activeInput.key !== followedDiff.current) return;
    const nextInput = diffInput(diffFor(leadFile));
    if (nextInput.key === activeInput.key) return;
    openDiffFor(leadFile, { preview: true, focus: false });
  };

  const handleSwapSides = () => {
    const prevSwapped = swapped;
    const nextSwapped = !swapped;
    toggleTabSwapped(tab.id);
    const editor = maybeEditorService();
    const openTabs = editor?.openTabs?.();
    if (!editor || !openTabs?.length) return;
    const orderedFiles = filesUnder(tree);
    const swaps = openComparisonSwaps(
      openTabs,
      orderedFiles.length ? orderedFiles : filesRef.current,
      tab.from,
      tab.to,
      prevSwapped,
      nextSwapped,
    );
    if (!swaps.length) return;
    const tabId = tab.id;
    const isStillTargetState = () =>
      useCompareTool.getState().tabs.find((t) => t.id === tabId)?.swapped === nextSwapped;
    void (async () => {
      for (const { closeKey, next } of swaps) {
        if (!isStillTargetState()) return;
        // oxlint-disable-next-line no-await-in-loop -- preserve active-tab order (background tabs first, active tab last)
        await openVcsDiff(next, { focus: false });
        if (isStillTargetState()) {
          // oxlint-disable-next-line no-await-in-loop -- close each replaced tab only after its replacement opens
          await editor.closeInput?.(closeKey);
        }
      }
    })().catch((err) => notifications().notify({ level: "error", title: "Could not show diff", body: String(err) }));
  };

  const selectedFile = current ? (files?.find((f) => sameComparisonFile(f, current)) ?? null) : null;
  const selectedTargets = useMemo(() => {
    const under = filesUnder(tree, selected);
    if (under.length) return under;
    return selectedFile ? [selectedFile] : [];
  }, [tree, selected, selectedFile]);
  const editableTargets = useMemo(() => selectedTargets.filter((f) => f.kind !== "deleted"), [selectedTargets]);
  const canJump = editableTargets.length > 0;
  const canGet = !tab.to;
  const selectedForShow = filesUnder(tree).length > 0 ? pickFile() : undefined;

  const runGet = async (targets: readonly ComparisonFile[]) => {
    if (!canGet || !targets.length) return;
    const revFiles = targets.flatMap(comparisonRevisionFiles);
    if (!(await getFilesFromRevision(revFiles))) return;
    selectForTab(tab.id, null);
    refreshTab(tab.id);
  };
  const previewInput = useMemo(() => {
    if (!showPreview) return null;
    const file = selectedFile ?? filesUnder(tree)[0] ?? null;
    return file ? diffInput(chainedDiff(tree, file, diffFor) ?? diffFor(file)) : null;
  }, [showPreview, selectedFile, tree, diffFor]);

  const selectOpened = () => {
    const editor = maybeEditorService();
    const activePath = editor?.activePath?.() ?? editor?.activeInput?.()?.path;
    if (!activePath) return;
    const node = [...byKey.values()].find((n) => n.file && repositoryPath(n.file.root, n.file.path) === activePath);
    if (node) {
      selectForTab(tab.id, node.file);
      revealNode(node);
    }
  };

  const nodeMenu = (node: FileTreeNode<ComparisonFile>, sel: ReadonlySet<string>): MenuItem[] => {
    const targets = sel.has(node.key) ? filesUnder(tree, sel) : node.file ? [node.file] : filesUnder([node]);
    const file = node.file ?? targets[0] ?? null;
    const editable = targets.filter((f) => f.kind !== "deleted");
    const copyPathTarget = node.file ? repositoryPath(node.file.root, node.file.path) : null;
    return [
      ...(file
        ? [
            {
              label: "Show Diff",
              icon: "diff" as const,
              shortcut: shortcutLabel("vcs.showDiff"),
              run: () => openDiffFor(file),
            },
            {
              kind: "action" as const,
              action: "vcs.showDiffInNewWindow" as const,
              label: "Show Diff in New Window",
            },
          ]
        : []),
      ...(editable.length
        ? [
            {
              label: "Jump to Source",
              icon: "external-link" as const,
              shortcut: shortcutLabel("ide.jumpToSource"),
              run: () => openSourceFiles(editable),
            },
          ]
        : []),
      ...(canGet && targets.length
        ? [
            {
              label: "Get",
              icon: "download" as const,
              run: () => void runGet(targets),
            },
          ]
        : []),
      ...(copyPathTarget
        ? [
            { kind: "separator" as const },
            {
              label: "Copy Path",
              icon: "copy" as const,
              run: () => void writeClipboardText(copyPathTarget),
            },
            {
              label: "Copy File Name",
              run: () => void writeClipboardText(basename(copyPathTarget)),
            },
          ]
        : []),
    ];
  };

  const rawLeft = tab.from.label;
  const rawRight = tab.to ? tab.to.label : tx("Local Working Tree");
  const leftLabel = swapped ? rawRight : rawLeft;
  const rightLabel = swapped ? rawLeft : rawRight;
  const comparisonLabel = `${leftLabel} ↔ ${rightLabel}`;
  const scopeTooltip = compareTabTooltip(tab);

  const listPanel = (
    <div className={styles.panel}>
      <div className={styles.toolbar} role="toolbar" aria-label="Comparison actions">
        <div className={styles.tools}>
          <IconButton icon="refresh" title="Refresh" size="small" onClick={() => refreshTab(tab.id)} />
          <IconButton
            icon="diff"
            title="Show Diff"
            size="small"
            disabled={!selectedForShow}
            onClick={() => selectedForShow && openDiffFor(selectedForShow)}
          />
          <IconButton
            icon="external-link"
            title="Jump to Source"
            size="small"
            disabled={!canJump}
            onClick={() => openSourceFiles(editableTargets)}
          />
          {canGet && (
            <IconButton
              icon="download"
              title="Get"
              size="small"
              disabled={!selectedTargets.length}
              onClick={() => void runGet(selectedTargets)}
            />
          )}
          <IconButton icon="swap-panels" title="Swap Sides" size="small" pressed={swapped} onClick={handleSwapSides} />
          <IconButton
            ref={viewRef}
            icon="eye"
            title="View Options"
            size="small"
            aria-haspopup="menu"
            onClick={() =>
              viewRef.current &&
              showContextMenu(bottomLeft(viewRef.current), [
                { kind: "header", label: "Group By" },
                { label: "Directory", checked: groupByDir, run: () => setGroupByDir(!groupByDir) },
                ...(multiRepo
                  ? [{ label: "Repository", checked: groupByRepo, run: () => setGroupByRepo(!groupByRepo) }]
                  : []),
                { kind: "separator" },
                { label: "Show Diff Preview", checked: showPreview, run: () => setShowPreview(!showPreview) },
              ])
            }
          />
          <IconButton
            icon="editor-preview"
            title="Preview Diff"
            size="small"
            pressed={showPreview}
            onClick={() => setShowPreview(!showPreview)}
          />
        </div>
        <div className={styles.tools}>
          <IconButton icon="locate" title="Select Opened File" size="small" onClick={selectOpened} />
          <IconButton icon="expand-all" title="Expand All" size="small" onClick={() => setCollapsed(new Set())} />
          <IconButton
            icon="collapse-all"
            title="Collapse All"
            size="small"
            onClick={() => setCollapsed(new Set(allDirs))}
          />
          <IconButton icon="close" title="Close Comparison" size="small" onClick={() => closeCompareTab(tab.id)} />
        </div>
      </div>

      <div className={styles.summary} title={scopeTooltip}>
        <span className={styles.summaryTitle}>{comparisonLabel}</span>
        {files ? <span className={styles.summaryCount}>{fileCount(files.length)}</span> : null}
      </div>

      <div ref={treeWrapRef} className={styles.treeWrap}>
        <ComparisonNotices result={result} files={files} error={error} fromLabel={tab.from.label} />
        {files && files.length > 0 ? (
          <Tree<FileTreeNode<ComparisonFile>>
            handleRef={treeRef}
            roots={tree}
            getKey={(n) => n.key}
            getLabel={(n) => n.name}
            getChildren={(n) => (n.file ? undefined : n.children)}
            isExpandable={(n) => !n.file}
            expanded={expanded}
            onExpandedChange={(next) => setCollapsed(new Set(allDirs.filter((k) => !next.has(k))))}
            selected={selected}
            multiSelect
            speedSearch
            horizontalScroll
            onSelectionChange={(sel, lead) => {
              setSelected(sel);
              const nextFile = lead?.file ?? filesUnder(tree, sel)[0] ?? null;
              selectForTab(tab.id, nextFile);
              followSelection(sel, lead?.file ?? null);
            }}
            onActivate={(n) => {
              if (n.file) openDiffFor(n.file);
            }}
            onJumpToSource={(node, sel) => {
              const targets = sel.has(node.key) ? filesUnder(tree, sel) : filesUnder([node]);
              openSourceFiles(targets.filter((f) => f.kind !== "deleted"));
            }}
            onContextMenu={(node, sel, e: MouseEvent) => {
              if (!node) return;
              showContextMenu(e, nodeMenu(node, sel));
            }}
            aria-label="Changed files"
            className={styles.tree}
            renderNode={(n) => {
              const file = n.file;
              if (!file) {
                return (
                  <span className={styles.row}>
                    <Icon name="folder" size={14} className={styles.icon} />
                    <span className={styles.name}>{n.name}</span>
                    {n.count > 0 && <span className={styles.nodeCount}>{fileCount(n.count)}</span>}
                  </span>
                );
              }
              const colorKind = file.kind === "untracked" ? "added" : file.kind;
              const parentDir = !groupByDir ? dirname(file.path) : "";
              const repoLabel = !grouped && multiRepo && file.root ? repoName(file.root) : "";
              const detailText = [repoLabel, parentDir && parentDir !== "." ? parentDir : ""]
                .filter(Boolean)
                .join(" · ");
              return (
                <span className={styles.row} data-tooltip-clipped={file.path}>
                  {(!tab.to && renderWorktreeFileIcon(file)) || (
                    <Icon name={fileIconName(n.name)} size={14} className={styles.icon} />
                  )}
                  <span
                    className={styles.name}
                    style={{ color: KIND_COLOR[colorKind] }}
                    {...tooltipAttrs(KIND_LABEL[colorKind])}
                  >
                    {n.name}
                  </span>
                  {file.oldPath && <span className={styles.detail}>{`← ${basename(file.oldPath)}`}</span>}
                  {detailText && <span className={styles.detail}>{detailText}</span>}
                  {file.added !== undefined && <span className={styles.added}>{`+${file.added}`}</span>}
                  {file.removed !== undefined && <span className={styles.removed}>{`−${file.removed}`}</span>}
                </span>
              );
            }}
          />
        ) : null}
      </div>
    </div>
  );

  if (!showPreview) return listPanel;

  return (
    <SplitGroup
      orientation={anchor === "bottom" ? "horizontal" : "vertical"}
      className={styles.split}
      storageKey={`openidea.vcs.compareSplit.${anchor === "bottom" ? "horizontal" : "vertical"}`}
    >
      <SplitPanel id="compare-files" defaultSize="48%" minSize="120px">
        {listPanel}
      </SplitPanel>
      <SplitHandle />
      <SplitPanel id="compare-preview" defaultSize="52%" minSize="120px">
        {previewInput ? (
          <DiffEditor key={previewInput.key} input={previewInput} />
        ) : (
          <EmptyState>
            <T>{files?.length ? "Select a file to preview its changes" : "No changes to preview"}</T>
          </EmptyState>
        )}
      </SplitPanel>
    </SplitGroup>
  );
}

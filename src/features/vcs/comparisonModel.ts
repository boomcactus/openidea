/** Shared comparison query, tree builder and diff-input helpers for Compare views. */
import { useEffect, useMemo, useState } from "react";
import type { ChangedFile, CompareResult } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import type { DiffData, DiffSide } from "./diffInput";
import { buildFileTree, type FileTreeNode } from "./fileTree";
import type { RevisionFile } from "./logChanges";
import { baseName } from "./model";
import { errorMessage } from "./ops";
import { repositoryPath } from "./repositoryPaths";
import { repoName } from "./store";

export interface Revision {
  rev: string;
  label: string;
}

export interface ScopedComparison {
  paths: string[];
  repositories: string[] | null;
}

export interface ComparisonFile extends ChangedFile {
  root: string;
  revision: string;
  added?: number;
  removed?: number;
}

export interface ComparisonResults {
  repositories: Array<Omit<CompareResult["repositories"][number], "files" | "revision"> & { files: ComparisonFile[] }>;
  skippedPaths: CompareResult["skippedPaths"];
}

/**
 * Diff content of one comparison file. `swapped` exchanges the two sides
 * (the Compare tool window's Swap Sides), for worktree and revision diffs alike.
 */
export function comparisonDiffData(
  file: ComparisonFile,
  from: Revision,
  to: Revision | null,
  swapped: boolean,
): DiffData {
  const missing = (label: string): DiffSide => ({ type: "text", text: "", label });
  const path = repositoryPath(file.root, file.path);
  const left: DiffSide =
    file.kind === "added" || file.kind === "untracked"
      ? missing("(does not exist)")
      : {
          type: "rev",
          rev: file.revision,
          label: from.label,
          path: file.oldPath ? repositoryPath(file.root, file.oldPath) : undefined,
        };
  const right: DiffSide =
    file.kind === "deleted"
      ? missing("(deleted)")
      : !to
        ? { type: "worktree" }
        : { type: "rev", rev: to.rev, label: to.label };
  return swapped ? { path, left: right, right: left } : { path, left, right };
}

/**
 * Get: what the working files take from the compared revision. A file the revision lacks is
 * deleted; a renamed one goes back to its old name.
 */
export function comparisonRevisionFiles(file: ComparisonFile): RevisionFile[] {
  const path = repositoryPath(file.root, file.path);
  if (file.kind === "added" || file.kind === "untracked") return [{ path }];
  if (!file.oldPath) return [{ path, from: { path, rev: file.revision } }];
  const old = repositoryPath(file.root, file.oldPath);
  return [{ path }, { path: old, from: { path: old, rev: file.revision } }];
}

export function comparisonEmpty(revision: string, repositories: number): string {
  return repositories === 1
    ? tx`No changes against ${revision} in 1 repository`
    : tx`No changes against ${revision} in ${repositories} repositories`;
}

export interface ComparisonQuery {
  cacheId?: number;
  fromRev: string;
  toRev: string | null;
  scope?: ScopedComparison;
  repositories?: readonly string[];
  repo: string | null;
  root: string | null;
  refreshTick?: number;
}

const comparisonCache = new Map<number, { key: string; result: ComparisonResults | null; error: string | null }>();

export function clearComparisonCache(cacheId?: number) {
  if (cacheId === undefined) comparisonCache.clear();
  else comparisonCache.delete(cacheId);
}

function comparisonError(err: unknown): string {
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") return err.message;
  return errorMessage(err);
}

export function useComparisonResult({
  cacheId,
  fromRev,
  toRev,
  scope,
  repositories,
  repo,
  root,
  refreshTick = 0,
}: ComparisonQuery) {
  const queryKey = JSON.stringify([fromRev, toRev, scope ?? null, repositories ?? null, repo, root, refreshTick]);
  const [outcome, setOutcome] = useState<{
    key: string;
    result: ComparisonResults | null;
    error: string | null;
  } | null>(() => {
    if (cacheId === undefined) return null;
    const cached = comparisonCache.get(cacheId);
    return cached?.key === queryKey ? cached : null;
  });

  useEffect(() => {
    if (cacheId !== undefined && comparisonCache.get(cacheId)?.key === queryKey) return;
    let alive = true;
    let pending = true;
    const request = nextRequestId();
    const compareRepo = async (targetRepo: string | null, targetRoot: string) => {
      const changes = await call(
        toRev
          ? commands.vcsDiffRevisions(targetRepo, fromRev, toRev)
          : commands.vcsDiffWithWorktree(targetRepo, fromRev),
      );
      return {
        root: targetRoot,
        files: changes.map((f) => ({ ...f, root: targetRoot, revision: fromRev })),
        error: null,
        missingRevision: false,
      };
    };
    const commit = (entry: { key: string; result: ComparisonResults | null; error: string | null }) => {
      if (cacheId !== undefined) comparisonCache.set(cacheId, entry);
      setOutcome(entry);
    };
    const load = async () => {
      if (scope) {
        const r = await call(commands.vcsComparePaths(scope.paths, fromRev, scope.repositories, request));
        if (!alive) return;
        commit({
          key: queryKey,
          result: {
            skippedPaths: r.skippedPaths,
            repositories: r.repositories.map(({ revision, files, ...repoEntry }) => ({
              ...repoEntry,
              files: revision ? files.map((f) => ({ ...f, root: repoEntry.root, revision })) : [],
            })),
          },
          error: null,
        });
        return;
      }
      const results =
        repositories && repositories.length > 1
          ? await Promise.all(
              repositories.map((targetRoot) =>
                compareRepo(targetRoot, targetRoot).catch((err) => ({
                  root: targetRoot,
                  files: [],
                  error: comparisonError(err),
                  missingRevision: false,
                })),
              ),
            )
          : [await compareRepo(repo, root ?? "")];
      if (alive) commit({ key: queryKey, result: { repositories: results, skippedPaths: [] }, error: null });
    };
    void load()
      .catch((e) => {
        if (!alive || isCancelled(e)) return;
        commit({ key: queryKey, result: null, error: comparisonError(e) });
      })
      .finally(() => {
        pending = false;
      });
    return () => {
      alive = false;
      if (scope && pending) void commands.cancelRequest(request).catch(() => undefined);
    };
  }, [cacheId, queryKey, fromRev, toRev, repo, root, scope, repositories]);

  const cached = cacheId !== undefined ? comparisonCache.get(cacheId) : undefined;
  const current = outcome?.key === queryKey ? outcome : cached?.key === queryKey ? cached : null;
  const result = current?.result ?? null;
  const error = current?.error ?? null;
  const files = useMemo(() => result?.repositories.flatMap((r) => r.files) ?? null, [result]);
  return { result, files, error, loading: current === null };
}

function flatComparisonNodes(files: readonly ComparisonFile[], disambiguate: boolean): FileTreeNode<ComparisonFile>[] {
  return [...files]
    .sort(
      (a, b) =>
        baseName(a.path).localeCompare(baseName(b.path)) ||
        a.path.localeCompare(b.path) ||
        a.root.localeCompare(b.root),
    )
    .map((f) => ({
      key: disambiguate ? `${f.root}:f:${f.path}` : `f:${f.path}`,
      name: baseName(f.path),
      file: f,
      children: [],
      count: 1,
    }));
}

function disambiguateLeafKeys(nodes: FileTreeNode<ComparisonFile>[]): FileTreeNode<ComparisonFile>[] {
  return nodes.map((n) => ({
    ...n,
    key: n.file ? `${n.file.root}:${n.key}` : n.key,
    children: n.children.length ? disambiguateLeafKeys(n.children) : n.children,
  }));
}

export function buildComparisonTree(
  result: ComparisonResults | null,
  files: readonly ComparisonFile[] | null,
  {
    grouped,
    groupByDir = true,
    scopePresent = false,
  }: {
    grouped: boolean;
    groupByDir?: boolean;
    scopePresent?: boolean;
  },
): FileTreeNode<ComparisonFile>[] {
  const multiRoot = !!files && new Set(files.map((f) => f.root)).size > 1;
  const build = (entries: readonly ComparisonFile[], disambiguate: boolean) => {
    if (!groupByDir) return flatComparisonNodes(entries, disambiguate);
    const tree = buildFileTree(entries, (f) => f.path);
    return disambiguate ? disambiguateLeafKeys(tree) : tree;
  };
  if (!grouped) return build(files ?? [], multiRoot);
  const results = result?.repositories ?? [];
  return (scopePresent ? results : results.filter((r) => r.files.length)).map((r): FileTreeNode<ComparisonFile> => {
    const prefix = (nodes: FileTreeNode<ComparisonFile>[]): FileTreeNode<ComparisonFile>[] =>
      nodes.map((n) => ({ ...n, key: `${r.root}:${n.key}`, children: prefix(n.children) }));
    return {
      key: r.root,
      name: repoName(r.root),
      file: null,
      count: r.files.length,
      children: prefix(build(r.files, false)),
    };
  });
}

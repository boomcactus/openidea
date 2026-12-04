/** Shared status notices and file-type icons for comparison dialogs and the Compare sidebar. */
import { tx } from "@/platform/i18n";
import { Icon, Spinner } from "@/ui";
import { useFilePresentation } from "@/ui/filePresentation";
import { displayPath } from "./compareData";
import { comparisonEmpty, type ComparisonFile, type ComparisonResults } from "./comparisonModel";
import { repositoryPath } from "./repositoryPaths";
import { repoName } from "./store";
import styles from "./common.module.css";

function WorktreeFileIcon({ path, size = 14 }: { path: string; size?: number }) {
  const { icon } = useFilePresentation(path);
  return <Icon name={icon} size={size} />;
}

/** A working-tree file shows the Project tree's icon (Java and Kotlin declarations, Spring config). */
export function renderWorktreeFileIcon(file: ComparisonFile, size = 14) {
  if (!file.root || file.kind === "deleted") return null;
  return <WorktreeFileIcon path={repositoryPath(file.root, file.path)} size={size} />;
}

export function ComparisonNotices({
  result,
  files,
  error,
  fromLabel,
}: {
  result: ComparisonResults | null;
  files: readonly ComparisonFile[] | null;
  error: string | null;
  fromLabel: string;
}) {
  const successful = result?.repositories.filter((r) => !r.error && !r.missingRevision).length ?? 1;
  const allMissing = !!result?.repositories.length && result.repositories.every((r) => r.missingRevision);
  const skipped = result?.skippedPaths.map((path) => displayPath(path)) ?? [];
  const skippedNames = skipped.slice(0, 5).join(", ");
  const skippedLabel = skipped.length > 5 ? tx`${skippedNames} and ${skipped.length - 5} more` : skippedNames;

  return (
    <>
      {error && (
        <div className={styles.error} role="alert">
          {error}
        </div>
      )}
      {result?.skippedPaths.length ? (
        <div className={styles.compareNotice}>{tx`Skipped content outside Git repositories: ${skippedLabel}`}</div>
      ) : null}
      {allMissing ? (
        <div className={styles.empty} role="status">
          {tx`No repository in the selection has revision ${fromLabel}`}
        </div>
      ) : (
        result?.repositories
          .filter((r) => r.error || r.missingRevision)
          .map((r) => (
            <div key={r.root} className={styles.compareNotice} role={r.missingRevision ? "status" : "alert"}>
              {r.missingRevision
                ? tx`${repoName(r.root)} has no revision ${fromLabel}`
                : tx`Cannot compare ${repoName(r.root)} against ${fromLabel}: ${r.error}`}
            </div>
          ))
      )}
      {!files && !error ? (
        <div className={styles.empty}>
          <Spinner size={14} />
        </div>
      ) : null}
      {files && !files.length && successful > 0 ? (
        <div className={styles.empty} role="status">
          {comparisonEmpty(fromLabel, successful)}
        </div>
      ) : null}
    </>
  );
}

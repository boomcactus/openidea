/**
 * IDEA's Compare With…: project tree (git and non-git projects alike), the
 * editor content menu and the editor tab menu. Outside the desktop app the OS
 * dialog is replaced by a browser file picker and the chosen file is compared
 * as text.
 */
import { expect, ipcCalls, openFromTree, stubDesktop, test } from "./fixtures";

test("project tree menu offers Compare With… for a file", async ({ workbench: page }) => {
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click({ button: "right" });
  // The accessible name carries the shortcut: "Compare With… ⌘D".
  await expect(page.getByRole("menuitem", { name: /^Compare With…/ })).toBeVisible();
  await page.keyboard.press("Escape");
});

test("editor tab menu offers Compare With…", async ({ workbench: page }) => {
  await openFromTree(page, "README.md");
  await page
    .getByRole("tablist", { name: "Editor tabs" })
    .getByRole("tab", { name: "README.md" })
    .click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: /^Compare With…/ })).toBeVisible();
  await page.keyboard.press("Escape");
});

test("editor menu offers Compare With…", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "README.md");
  await editor.locator(".cm-content").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: /^Compare With…/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Compare with Clipboard", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
});

test("Compare With… compares against a file picked in the browser", async ({ workbench: page }) => {
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click({ button: "right" });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: /^Compare With…/ }).click();
  await (await chooser).setFiles({ name: "other.md", mimeType: "text/markdown", buffer: Buffer.from("other text\n") });
  const tabs = page.getByRole("tablist", { name: "Editor tabs" });
  await expect(tabs.getByRole("tab", { name: /other\.md/ })).toBeVisible({ timeout: 15_000 });
});

for (const fragment of [false, true]) {
  test(`clipboard comparison labels the ${fragment ? "selection" : "file"} and its origin`, async ({
    workbench: page,
  }) => {
    await page.evaluate(async (fragment) => {
      const path = "/dev/acme-api/src/estimate.ts";
      const source = "const estimate = 4;\nconst total = estimate + 1;\n";
      const backend = "/src/editor/core/backend.ts";
      (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, source);
      const service = "/src/workbench/contributions.ts";
      await (await import(/* @vite-ignore */ service)).editorService().openFile(path);
      const editor = "/src/editor/api.ts";
      const { view } = (await import(/* @vite-ignore */ editor)).activeEditor()!;
      view.dispatch({ selection: { anchor: 0, head: fragment ? source.indexOf("\n") : 0 } });
      view.focus();
      Object.defineProperty(navigator, "clipboard", {
        value: { readText: async () => "const estimate = 3;\n" },
        configurable: true,
      });
      localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split", collapse: false }));
      const actions = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ actions)).executeAction("diff.compareWithClipboard");
    }, fragment);

    const toolbar = page.getByRole("toolbar", { name: "Diff", exact: true });
    const viewer = toolbar.locator("..");
    const file = fragment ? "Selection from estimate.ts" : "estimate.ts";
    const caption = viewer.getByTitle(`${file} src`, { exact: true });
    const clipboard = viewer.getByTitle("From Clipboard", { exact: true });
    await expect(clipboard).toBeVisible();
    await expect(caption.getByText("src", { exact: true })).toBeVisible();
    await expect(caption.getByText(file, { exact: true })).toHaveCSS("font-size", "13px");
    await expect(caption.getByText("src", { exact: true })).toHaveCSS("font-size", "12px");
    const sides = viewer.locator(".cm-content");
    await expect(sides.first()).toContainText("const estimate = 3;");
    await expect(sides.last()).toContainText("const estimate = 4;");
    const remainingLine = sides.last().getByText("const total =", { exact: false });
    if (fragment) await expect(remainingLine).toBeHidden();
    else await expect(remainingLine).toBeVisible();
    const tabs = page.getByRole("tablist", { name: "Editor tabs" });
    const title = `Clipboard ↔ estimate.ts${fragment ? " (selection)" : ""}`;
    await expect(tabs.getByRole("tab", { name: title, exact: true })).toBeVisible();

    await toolbar.getByRole("button", { name: "Swap Sides", exact: true }).click();
    await expect(caption).toBeVisible();
    expect((await caption.boundingBox())!.x).toBeLessThan((await clipboard.boundingBox())!.x);
    await toolbar.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Unified Viewer", exact: true }).click();
    await expect(viewer.getByTitle(`${file} src → From Clipboard`, { exact: true })).toBeVisible();
  });
}

test("Compare with Branch opens a named closable tab in Compare and supports keyboard workflow and multi-tab switching", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1280, height: 780 });
  await stubDesktop(page);
  await page.evaluate(async () => {
    const root = "/dev/acme-api";
    const h = window.__ipc.handlers;
    h.window_open_comparison = () => null;
    h.vcs_roots = () => [{ root, operation: null, head: "feature/ui", headCommit: "2222222" }];
    h.vcs_branch_info = () => ({
      head: "feature/ui",
      headCommit: "2222222",
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: null,
    });
    h.vcs_status = () => [];
    h.vcs_branches = () => [
      { name: "main", isRemote: false, isCurrent: false, upstream: null, ahead: 0, behind: 0 },
      { name: "feature/ui", isRemote: false, isCurrent: true, upstream: null, ahead: 0, behind: 0 },
    ];
    h.vcs_tags = () => [];
    h.vcs_compare_scope = ({ paths }) => ({
      singleFile: false,
      repositories: [root],
      skippedPaths: [],
      paths,
    });
    h.vcs_compare_paths = () => ({
      skippedPaths: [],
      repositories: [
        {
          root,
          revision: "main",
          files: [
            { path: "src/estimate.ts", kind: "modified", oldPath: null },
            { path: "src/ledger.ts", kind: "modified", oldPath: null },
          ],
          error: null,
          missingRevision: false,
        },
      ],
    });
    h.vcs_diff_revisions = () => [{ path: "src/release.ts", kind: "modified", oldPath: null }];
    h.vcs_file_at = ({ path }) =>
      String(path).endsWith("estimate.ts") ? "export const estimate = 1;\n" : "export const ledger = 'v1';\n";
    h.vcs_file_mode = () => "100644";
    h.fs_read_file = ({ path }) =>
      String(path).endsWith("estimate.ts") ? "export const estimate = 2;\n" : "export const ledger = 'v2';\n";
    h.fs_stat = () => ({ size: 32, binary: false, tooLarge: false, readonly: false });

    const store = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow } = await import(/* @vite-ignore */ store);
    useVcs.setState({ available: true, root, repo: root, roots: [root], branchesLoaded: true });
    await refreshNow();
    const ctx = "/src/platform/context.ts";
    (await import(/* @vite-ignore */ ctx)).setContext("vcsAvailable", true);
  });

  await page.getByRole("treeitem", { name: "src", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Git", exact: true }).hover();
  await page.getByRole("menuitem", { name: /^Compare with Branch/ }).click();

  const revInput = page.getByRole("textbox", { name: "Revision" });
  await revInput.fill("main");
  await expect(page.getByRole("option", { name: "main local", exact: true })).toBeVisible();
  await revInput.press("Enter");
  expect(await ipcCalls(page, "window_open_comparison")).toEqual([]);

  const stripe = page.locator('[data-stripe-button="compare"]');
  await expect(stripe).toBeVisible();
  await expect(stripe).toHaveAttribute("aria-pressed", "true");
  await expect(stripe).toContainText("2");

  const compareTabs = page.getByRole("tablist", { name: "Comparisons" });
  await expect(compareTabs.getByRole("tab", { name: /src \(main ↔ Local\)/ })).toBeVisible();

  const tree = page.getByRole("tree", { name: "Changed files" });
  await expect(tree.getByText("estimate.ts", { exact: true })).toBeVisible();
  await expect(tree).toBeFocused();
  // Browse the tree with ArrowDown / ArrowUp and open the selected diff with Enter.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(tree.getByRole("treeitem", { name: /estimate\.ts/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await expect(tree.getByRole("treeitem", { name: /ledger\.ts/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");

  const editorTabs = page.getByRole("tablist", { name: "Editor tabs" });
  await expect(editorTabs.getByRole("tab", { name: "estimate.ts (main ↔ Your version)", exact: true })).toBeVisible();

  // Clicking another file in Compare switches the active preview diff tab live.
  await tree.getByText("ledger.ts", { exact: true }).click();
  await expect(editorTabs.getByRole("tab", { name: "ledger.ts (main ↔ Your version)", exact: true })).toBeVisible();

  // Opening a commit/branch comparison opens a second closable tab in Compare.
  await page.evaluate(async () => {
    const ops = "/src/features/vcs/operations.tsx";
    const { showCompareRevisions } = await import(/* @vite-ignore */ ops);
    showCompareRevisions("1111aaaa", "2222bbbb", "1111aaaa", "2222bbbb");
  });
  await expect(compareTabs.getByRole("tab")).toHaveCount(2);
  await expect(compareTabs.getByRole("tab", { name: /1111aaaa ↔ 2222bbbb/ })).toBeVisible();
  await expect(tree.getByText("release.ts", { exact: true })).toBeVisible();
  await expect(stripe).toContainText("1");

  // Close the second tab via its tab close button, then close the remaining tab with Delete.
  const secondTab = compareTabs.getByRole("tab", { name: /1111aaaa ↔ 2222bbbb/ });
  await secondTab.locator("..").getByRole("button", { name: "Close Tab" }).click();
  await expect(compareTabs.getByRole("tab")).toHaveCount(1);
  await expect(tree.getByText("estimate.ts", { exact: true })).toBeVisible();

  const remainingTab = compareTabs.getByRole("tab", { name: /src \(main ↔ Local\)/ });
  await remainingTab.focus();
  await page.keyboard.press("Delete");
  await expect(stripe).toHaveCount(0);
});

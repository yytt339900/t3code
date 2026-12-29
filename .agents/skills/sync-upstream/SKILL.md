---
name: sync-upstream
description: >-
  Sync this DIY fork (origin/diy/main) with upstream pingdotgg/t3code (upstream/main),
  resolve merge conflicts while preserving all custom DIY modules, verify types/i18n/tests,
  rebuild the local Windows Electron desktop app, and fast-forward diy/main after user review.
  Use whenever the user asks to sync upstream, merge upstream, align with pingdotgg/t3code,
  or rebuild their local T3 Code desktop build after syncing.
---

# Sync Upstream (DIY Fork Runbook)

This repository (`https://github.com/yytt339900/t3code.git`, branch `diy/main`) is a customized fork of `pingdotgg/t3code` (`upstream/main`). Follow this runbook to sync cleanly without losing DIY features or breaking the user's running desktop app.

## 1. Safe Branch & Merge Setup

1. Ensure `upstream` remote points to `https://github.com/pingdotgg/t3code.git` (`git remote get-url upstream`), then fetch `upstream/main`:
   ```powershell
   git fetch upstream main
   ```
2. Always work on an isolated local sync branch off `diy/main` — **never** merge directly onto `diy/main` or push before user verification:
   ```powershell
   git checkout -B diy/sync-upstream diy/main
   git merge --no-commit --no-ff upstream/main
   ```
3. Audit conflict scope first (`git diff --name-only --diff-filter=U`) and check if upstream rewrote any major subsystem overlapping a DIY module. Only pause and ask the user (`ask_question`) when there is a genuine product/architecture choice (e.g. adopting a major upstream UI rewrite vs keeping a DIY UI).

## 2. Protected DIY Modules & Invariants

Preserve these custom modules and invariants across every upstream merge:

- **Account Pool & Routing**:
  - `packages/shared/src/accountPool.ts`, `apps/server/src/orchestration-v2/AccountPool.ts`, `UsageLimitRecoveryWorker.ts`, `ProviderTurnStartService.ts`, `ThreadManagementService.ts`, `apps/server/src/mcp/OrchestratorMcpService.ts`.
  - **Pi pool instructions**: keep `PI_T3_POOL_COMMAND` / `POOLED_ORCHESTRATION_INSTRUCTIONS` in `packages/provider-pi/src/server/mcpExtension.ts`.
  - **Subagent handoff compaction**: in `apps/server/src/orchestration-v2/ProjectionStore.ts` (`compactHandoffItem`), do **not** wipe `subagent` `prompt: ""` / `result: null`; keep bounded prefixes (`2_001` chars for `prompt`, `501` chars for `result`) so `historicalHandoffMessage` preserves delegated task context across retries/switches.
  - **Legacy migration 0127**: in `apps/server/src/persistence/Migrations.ts`, preserve `legacyQuotaIndex` reconciliation (using dynamic `import("./Migrations/127_ScheduledRunPromptIndex.ts")`).
- **Provider Settings UI**:
  - OAuth expiry warnings & one-click inline re-login (`providerAuthExpiry.ts`, `useInlineProviderAuth.ts`, `ProviderInstanceRow.tsx`, `ProviderAuthenticationSection.tsx`, `ProviderStatusBanner.tsx`, `UsageLimitsPooled.tsx`).
  - Split text-generation tasks in Settings → Threads (`SettingsPanels.tsx`) + `TASKS` in `TextGeneratorsSettings.tsx` (including `plainLanguageTranslationModelSelection` and `promptSuggestionModelSelection`).
  - "Add Claude account" with its own config folder and automatic sign-in (`ClaudeAccountChoice` in `AddProviderInstanceDialog.tsx`, `autoStart` in `ProviderWizardAuthenticationStep.tsx`, `CLAUDE_ACCOUNT_HOME_PREFIX`), and the list row's sign-in button (`QuickSignInButton` in `ProviderInstanceRow.tsx`).
  - Cross-account shared hidden models & model order (`packages/shared/src/serverSettings.ts`: `modelListPeers`, `inheritModelPreferences`, `alignModelPreferences`), and the sentence in `ProviderModelsSection.tsx` that says so.
  - Local ZCode / Qwen branding & Usage access (`packages/shared/src/acpAgentUsage.ts`, `ProviderInstanceParts.tsx`, `ProviderInstanceDetail.tsx`, and mobile `SubagentMeta.tsx`, `ThreadHandoffRow.tsx`, `SubagentRow.tsx`, `thread-handoff-row.tsx`).
- **Next-Prompt Suggestions (Dual-Track)**:
  - Keep upstream native prediction (`codex`, `claudeAgent`, `pi`, ACP) **and** DIY `PromptSuggestionService.ts` (`PREDICTS_OWN_NEXT_PROMPT` includes `"codex"`, `"claudeAgent"`, `"pi"`), `promptSuggestionModelSelection`, `orchestration.requestPromptSuggestion` RPC, and manual lightbulb button (`PromptSuggestionButton.tsx`).
- **Usage Limits & Pricing**:
  - Unified HTTP quota cards (`collectHttpQuotaPools`), `HttpQuotaReauthCard`, `ProviderAuthAttentionCard`, `blockedByWeekly` / `WEEKLY_LIMIT_USED_UP`, Qwen/ZCode/DeepSeek Beijing peak pricing (`usagePricing.ts`, `usageScanCache.ts` keeps `(entry.p === "qwen" && version < 20)`), Antigravity Gemini-only filter & canonical model aliases (`antigravityUsageReader.ts`).
- **Plain-Language Translation**:
  - `PlainLanguageTranslation.ts`, `PlainLanguageTranslateButton.tsx`, `plainLanguageTranslations.ts`, `serverTranslatePlainLanguage` RPC.
  - Keep `generatePlainLanguageTranslation` and `generatePromptSuggestion` forwarded in `packages/provider-core/src/server/lazyAdapter.ts`.
- **ACP Qwen/ZCode & Codex Shadow-Local**:
  - `packages/provider-acp-registry/src/server/{askUserQuestionAcp,exitPlanModeAcp,qwenAcp,zcodeMaintenance}.ts`, `CodexHomeLayout.ts`, `ClaudeHome.ts`.

## 3. High-Leverage Conflict Resolution Shortcuts

- **22 i18n JSON catalogs (`apps/{web,mobile}/src/i18n/translations/*.json`)**:
  Never hand-resolve JSON conflicts. Run the 3-way key merger script:
  ```powershell
  node .agents/skills/sync-upstream/scripts/merge-i18n.mjs
  ```
  Then regenerate & verify catalogs:
  ```powershell
  .\node_modules\.bin\vp.cmd run --filter @t3tools/web i18n:generate
  .\node_modules\.bin\vp.cmd fmt apps/web/src/i18n/translations apps/mobile/src/i18n/translations
  .\node_modules\.bin\vp.cmd run i18n:check
  .\node_modules\.bin\vp.cmd run i18n:untranslated
  ```
- **Heavily diverging UI files (e.g. `UsageLimitsPooled.tsx` on web & mobile)**:
  When 3-way merge produces noisy conflict hunks, inspect `git diff HEAD upstream/main -- <file>`, reset to `--ours`, and cherry-apply only the genuine upstream improvements.
- **Files upstream deleted, split or rewrote**:
  Taking theirs drops the fork's changes without a conflict marker. For each one, read `git diff <merge-base> HEAD -- <old file>` and port every hunk to where the code lives now, or list it as dropped in the merge commit message.
- **Fork strings lost from the catalogs**:
  After `i18n:generate`, a fork-only key missing from `en.json` means the UI that used it is gone. Compare with `git show HEAD:apps/web/src/i18n/translations/en.json` before committing.
- **Fork code built on generated schemas**:
  `packages/effect-acp/src/rpc.ts` extends generated ACP schemas. The generator can turn a `Schema.Struct` into `Schema.suspend`, whose `.fields` is `undefined`, so a spread silently drops fields.
- **Post-merge scan of DIY-only files**:
  Scan `git diff --name-only <merge-base>..HEAD` for stale imports or renamed upstream APIs (remember: no `@t3tools/contracts` or `effect` barrel imports; check `ProviderTextGeneration` / `ProviderRegistry` / `UsageLimitSources` interface additions).

## 4. Verification (Windows PowerShell 5.1)

1. If `pnpm-lock.yaml` changed, install deps first (ensure `.t3/setup-running` does not exist):
   ```powershell
   .\node_modules\.bin\vp.cmd i
   ```
2. Run typecheck + Effect lint by directory group (avoids Windows' 8191-char `.cmd` line limit and never runs plain `vp lint`/`vp check`):
   ```powershell
   .\node_modules\.bin\effect-tsgo.cmd vp check --no-fmt packages/contracts/src packages/shared/src packages/client-runtime/src packages/provider-core/src packages/effect-acp/src packages/provider-acp/src packages/provider-acp-registry/src packages/provider-opencode/src packages/provider-pi/src
   .\node_modules\.bin\effect-tsgo.cmd vp check --no-fmt apps/web/src
   .\node_modules\.bin\effect-tsgo.cmd vp check --no-fmt apps/mobile/src apps/mobile-nitro/src
   .\node_modules\.bin\effect-tsgo.cmd vp check --no-fmt apps/server/src apps/server/integration apps/server/benchmarks
   .\node_modules\.bin\vp.cmd run knip
   ```
3. Run targeted tests on DIY & merged modules (do **not** run repo-wide `vp run -r test`):
   ```powershell
   .\node_modules\.bin\vp.cmd test run `
     packages/shared/src/accountPool.test.ts `
     packages/shared/src/usageLimits.test.ts `
     packages/shared/src/serverSettings.test.ts `
     packages/effect-acp/src `
     packages/provider-acp-registry/src/server/askUserQuestionAcp.test.ts `
     packages/provider-core/src/server/lazyAdapter.test.ts `
     apps/server/src/orchestration-v2/AccountPool.test.ts `
     apps/server/src/orchestration-v2/PromptSuggestionService.test.ts `
     apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.test.ts `
     apps/server/src/orchestration-v2/runtimeLayer.test.ts `
     apps/server/src/provider/AgentContextBudget.test.ts `
     apps/server/src/policy/ManagedPolicy.test.ts `
     apps/server/src/serverSettings.test.ts `
     apps/server/src/textGeneration/PlainLanguageTranslation.test.ts `
     apps/server/src/usage/UsageLimitSources.test.ts `
     apps/server/src/usage/usagePricing.test.ts `
     apps/server/src/mcp/DelegatedAccountPoolRouting.integration.test.ts `
     apps/web/src/providerInstances.test.ts `
     apps/web/src/composerDraftStore.test.ts `
     apps/web/src/components/chat/ThreadDetailsUsage.logic.test.ts `
     apps/web/src/components/chat/ProviderStatusBanner.test.ts `
     apps/web/src/components/chat/providerIconUtils.test.ts `
     apps/mobile/src/lib/modelOptions.test.ts
   ```
4. Run the browser tests of the DIY settings UI. Starting the browser takes a few seconds, so keep them apart from the unit tests:
   ```powershell
   .\node_modules\.bin\vp.cmd test run `
     apps/web/src/components/settings/AddProviderInstanceDialog.environment.browser.test.tsx `
     apps/web/src/components/settings/ProviderSetupSection.browser.test.tsx `
     apps/web/src/components/settings/ProviderSettingsPanel.environment.browser.test.tsx `
     apps/web/src/components/usage/UsageLimitsPooled.browser.test.tsx
   ```
   If a test fails, run it on `upstream/main` in a separate worktree before blaming the merge.
5. Format changed files (`vp fmt`), check `git diff --check`, and commit the merge on `diy/sync-upstream`.

## 5. Local Desktop Rebuild & Final Push

1. **Never kill the user's running T3 Code process.** Ask the user to exit T3 Code first if they want to test via their desktop shortcut, or offer `.\node_modules\.bin\vp.cmd run dev:desktop` for isolated preview.
2. Once the user exits T3 Code, rebuild the local Electron app and verify the desktop shortcut via:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .agents/skills/sync-upstream/scripts/rebuild-desktop.ps1
   ```
3. Only after the user confirms the rebuilt app works, fast-forward `diy/main`, push, and remove the sync branch:
   ```powershell
   git merge-base --is-ancestor origin/diy/main diy/sync-upstream
   git checkout -B diy/main diy/sync-upstream
   git push -u origin diy/main
   git branch -d diy/sync-upstream
   ```

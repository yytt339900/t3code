import { AuthProvidersManageScope } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaPools,
  collectLimitAccounts,
  collectLimitPools,
  type HttpQuotaReauthAction,
} from "@t3tools/shared/usageLimits";
import { collectExternalUsageLinks, collectLimitNotices } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { UsageAccessQuestion, type UsageAccessPrompt } from "./UsageAccessDialog";
import { UsageLimitLedger } from "./UsageLimitLedger";

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

function ExternalUsageMessage({ link }: { readonly link: ExternalUsageLink }) {
  return link.url === CHATGPT_USAGE_URL ? (
    <T>
      T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex
      CLI subscription login to see limits here.
    </T>
  ) : (
    (link.message ?? null)
  );
}

function ManageUsageButton({ link }: { readonly link: ExternalUsageLink }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
    >
      {gt`Manage usage`}
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

function HttpQuotaReauthCard({ reauth }: { readonly reauth: HttpQuotaReauthAction }) {
  const canManageProviders = useEnvironmentScope(reauth.environmentId, AuthProvidersManageScope);
  const runReauth = useAtomCommand(serverEnvironment.reauthUsageLimitSource, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [verificationUrl, setVerificationUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const gt = useGT();

  const startReauth = async () => {
    if (!readEnvironmentScope(reauth.environmentId, AuthProvidersManageScope)) return;
    setBusy(true);
    setError(null);
    const result = await runReauth({
      environmentId: reauth.environmentId,
      input: { sourceId: reauth.sourceId, accountId: reauth.accountId },
    });
    setBusy(false);
    if (result._tag === "Success") {
      if (result.value.status === "authenticated") {
        setPending(false);
        setVerificationUrl(null);
        return;
      }
      setPending(true);
      const url = result.value.verificationUrl ?? null;
      setVerificationUrl(url);
      if (url) void ensureLocalApi().shell.openExternal(url);
      return;
    }
    setPending(false);
    setError(gt`Could not start sign-in. Try again.`);
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border/60 p-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-sm font-medium text-foreground">
          {pending ? <T>Waiting for sign-in…</T> : <T>Sign-in expired</T>}
        </span>
        <p className="text-xs text-muted-foreground">
          {error ??
            (pending ? (
              <T>Complete authorization in your browser. Limits will refresh automatically.</T>
            ) : (
              (reauth.reason ?? <T>Sign in again to refresh subscription limits.</T>)
            ))}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {verificationUrl ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => void ensureLocalApi().shell.openExternal(verificationUrl)}
          >
            <T>Open browser</T>
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        ) : null}
        <Button
          size="xs"
          variant={pending ? "outline" : "default"}
          disabled={busy || !canManageProviders}
          onClick={() => void startReauth()}
        >
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          {busy ? <T>Starting…</T> : pending ? <T>Retry</T> : <T>Sign in again</T>}
        </Button>
      </div>
    </div>
  );
}

export function UsageLimitsSection({
  now: refreshedAt,
  accessPrompts,
}: {
  readonly now: number;
  readonly accessPrompts: readonly UsageAccessPrompt[];
}) {
  const now = Math.max(refreshedAt, Date.parse(`${useNowMinute()}:00Z`));
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const gt = useGT();
  const m = useMessages();

  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const httpPools = collectHttpQuotaPools(presentations, now);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const hasBalances = pools.length > 0 || httpPools.some(({ pool }) => pool.accounts.length > 0);
  const prompts = hasBalances ? [] : accessPrompts;
  const notices = collectLimitNotices(presentations, m, false, prompts);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {pools.map((pool) => (
        <UsageLimitLedger
          key={pool.driver}
          pool={pool}
          now={now}
          showMachine={presentations.size > 1}
        />
      ))}
      {httpPools.map(({ key, label, pool, reauth }) => (
        <div key={key} className="min-w-0 space-y-2">
          <UsageLimitLedger
            pool={pool}
            label={label}
            now={now}
            showMachine={presentations.size > 1}
          />
          {reauth && <HttpQuotaReauthCard key={JSON.stringify(reauth)} reauth={reauth} />}
        </div>
      ))}
      {externalLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-base font-semibold">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-xs text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}
      {prompts.length > 0 ? (
        <UsageAccessQuestion prompts={prompts} />
      ) : !hasBalances &&
        httpPools.length === 0 &&
        externalLinks.length === 0 &&
        notices.length === 0 ? (
        <p className="text-sm text-muted-foreground">{gt`No limits reported.`}</p>
      ) : null}
      <LimitNotices notices={notices} />
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}

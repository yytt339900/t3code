import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const setup = vi.hoisted(() => ({
  auth: null as ProviderAuthState | null,
  installation: null as ProviderInstallState | null,
  authState: vi.fn(() => "auth"),
  installState: vi.fn(() => "installation"),
  startAuth: vi.fn(),
  completeAuth: vi.fn(),
  respondAuth: vi.fn(),
  cancelAuth: vi.fn(),
  logoutAuth: vi.fn(),
  startInstall: vi.fn(),
  cancelInstall: vi.fn(),
  removeInstall: vi.fn(),
  confirm: vi.fn(),
  openExternal: vi.fn(),
  providers: [] as readonly ServerProvider[],
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const Atom = await import("effect/reactivity/Atom");
  const providersAtom = Atom.make(() => setup.providers);
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => providersAtom) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: setup.authState as never,
      providerInstallState: setup.installState as never,
      startProviderAuth: setup.startAuth as never,
      completeProviderAuth: setup.completeAuth as never,
      respondProviderAuth: setup.respondAuth as never,
      cancelProviderAuth: setup.cancelAuth as never,
      logoutProviderAuth: setup.logoutAuth as never,
      startProviderInstall: setup.startInstall as never,
      cancelProviderInstall: setup.cancelInstall as never,
      removeProviderInstallation: setup.removeInstall as never,
    },
  };
});
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
const queryListeners = vi.hoisted(() => new Set<() => void>());
vi.mock(import("../../state/query"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    queryListeners.add(listener);
    return () => queryListeners.delete(listener);
  };
  return {
    ...(await original()),
    useEnvironmentQuery: ((atom: string) => ({
      data: useSyncExternalStore(subscribe, () =>
        atom === "auth" ? setup.auth : setup.installation,
      ),
      error: null,
      isPending: false,
      refresh: vi.fn(),
    })) as never,
  };
});
const publish = () =>
  act(async () => {
    for (const listener of queryListeners) listener();
  });
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () =>
    ({ dialogs: { confirm: setup.confirm }, shell: { openExternal: setup.openExternal } }) as never,
}));

import { ProviderInstanceRow } from "./ProviderInstanceRow";
import { ProviderSetupSection } from "./ProviderSetupSection";
import { ProviderWizardAuthenticationStep } from "./ProviderWizardAuthenticationStep";

const environmentId = EnvironmentId.make("remote-google");
const instanceId = ProviderInstanceId.make("antigravity_work");
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("antigravity"),
  installed: true,
  enabled: true,
  version: "test-version",
  status: "error",
  auth: { status: "unauthenticated" },
  checkedAt: "2026-09-02T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  setup: { canAuthenticate: true, canInstall: true },
};

function authState(patch: Partial<ProviderAuthState> = {}): ProviderAuthState {
  return {
    instanceId,
    phase: "waiting",
    flowId: "flow-1",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-only",
    expiresAt: "2026-09-02T00:05:00.000Z",
    message: null,
    ...patch,
  };
}

interface SectionOptions {
  readOnly?: boolean;
  provider?: ServerProvider;
  enabled?: boolean;
  binaryPath?: string;
}

function section(options: SectionOptions = {}) {
  return (
    <ProviderSetupSection
      environmentId={environmentId}
      environmentLabel="Remote Google device"
      instanceId={instanceId}
      provider={options.provider ?? provider}
      binaryPath={options.binaryPath}
      enabled={options.enabled ?? true}
      readOnly={options.readOnly ?? false}
      displayName="Antigravity"
      managedRuntime
    />
  );
}

async function renderSetup(options: SectionOptions = {}) {
  const screen = await render(section(options));
  const { container } = screen;
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (element) => element.textContent === label || element.getAttribute("aria-label") === label,
    ) ?? null;
  return Object.assign(screen, {
    button,
    async click(label: string) {
      const target = button(label);
      expect(target, `button ${label}`).not.toBeNull();
      expect(target!.disabled, `${label} disabled`).toBe(false);
      await act(async () => target!.click());
    },
    occurrences: (text: string) => (container.textContent ?? "").split(text).length - 1,
    callbackInput: () =>
      container.querySelector<HTMLInputElement>(`[id="provider-callback-${instanceId}"]`)!,
  });
}

function resetSetup() {
  vi.clearAllMocks();
  setup.auth = authState();
  setup.installation = {
    driver: ProviderDriverKind.make("antigravity"),
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
  };
  for (const command of [
    setup.startAuth,
    setup.completeAuth,
    setup.cancelAuth,
    setup.logoutAuth,
    setup.startInstall,
    setup.cancelInstall,
    setup.removeInstall,
  ]) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  setup.confirm.mockReset().mockResolvedValue(false);
}

describe("Sign-in started for the user", () => {
  const claude: ServerProvider = {
    ...provider,
    instanceId: ProviderInstanceId.make("claudeAgent_2"),
    driver: ProviderDriverKind.make("claudeAgent"),
  };
  const url = "https://claude.ai/oauth/authorize";
  const browserStep = (flowId: string, acceptsCallback: boolean) =>
    authState({
      instanceId: claude.instanceId,
      flowId,
      authorizationUrl: url,
      interaction: { type: "browser", id: "browser", url, requiresConsent: false, acceptsCallback },
    });
  const idle = authState({
    instanceId: claude.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
  });

  it("starts a new account's sign-in once and opens only the page of that sign-in", async () => {
    resetSetup();
    setup.providers = [claude];
    setup.auth = idle;
    setup.startAuth.mockResolvedValue({ _tag: "Success", value: { flowId: "new" } });
    await using _screen = await render(
      <ProviderWizardAuthenticationStep
        environmentId={environmentId}
        environmentLabel="Remote"
        instanceId={claude.instanceId}
        autoStart
        onFinish={() => {}}
      />,
    );
    expect(setup.startAuth).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { instanceId: claude.instanceId, callbackMode: "client" },
    });
    setup.auth = browserStep("other", true);
    await publish();
    expect(setup.openExternal).not.toHaveBeenCalled();
    setup.auth = browserStep("new", true);
    await publish();
    expect(setup.openExternal).toHaveBeenCalledExactlyOnceWith(url);
    setup.auth = idle;
    await publish();
    expect(setup.startAuth).toHaveBeenCalledTimes(1);
  });

  it("signs in from the provider list, and opens the provider when it needs a pasted code", async () => {
    resetSetup();
    setup.auth = idle;
    setup.startAuth.mockResolvedValue({ _tag: "Success", value: { flowId: "new" } });
    const onSelect = vi.fn();
    const row = (current: ServerProvider) => (
      <ProviderInstanceRow
        environmentId={environmentId}
        instanceId={current.instanceId}
        readOnly={false}
        instance={{ driver: current.driver, enabled: true, displayName: "Work" }}
        provider={current}
        projectOverride={undefined}
        isUpdateDispatching={false}
        selected={false}
        onSelect={onSelect}
      />
    );
    await using screen = await render(row(claude));
    await screen.getByRole("button", { name: "Sign in to Work" }).click();
    expect(setup.startAuth).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
    setup.auth = browserStep("new", true);
    await publish();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(setup.openExternal).not.toHaveBeenCalled();

    setup.auth = idle;
    const signedIn = (expiresAt: string): ServerProvider => ({
      ...claude,
      status: "ready",
      checkedAt: "2999-01-01T00:00:00.000Z",
      auth: { status: "authenticated", expiresAt },
    });
    await screen.rerender(row(signedIn("2999-01-02T00:00:00.000Z")));
    expect(screen.getByRole("button", { name: "Renew sign-in for Work" }).query()).not.toBeNull();
    await screen.rerender(row(signedIn("2999-04-01T00:00:00.000Z")));
    expect(screen.getByRole("button", { name: "Renew sign-in for Work" }).query()).toBeNull();
  });
});

describe("Antigravity setup", () => {
  it("waits for verified auth after submitting a callback to the selected environment", async () => {
    resetSetup();
    const callbackUrl = "http://127.0.0.1:5555/?state=test-only&code=test-only";
    await using screen = await renderSetup();
    await userEvent.fill(screen.callbackInput(), callbackUrl);
    await screen.click("Continue");

    expect(setup.completeAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, flowId: "flow-1", callbackUrl },
    });
    expect(screen.occurrences("Signed in.")).toBe(0);
    expect(screen.callbackInput().value).toBe("");

    setup.auth = authState({ phase: "verifying", authorizationUrl: null });
    await publish();
    expect(screen.occurrences("Signed in.")).toBe(0);
    setup.auth = authState({ phase: "succeeded", authorizationUrl: null });
    await screen.rerender(
      section({
        provider: { ...provider, status: "ready", auth: { status: "authenticated" } },
      }),
    );
    expect(screen.occurrences("Signed in.")).toBe(1);
  });
});

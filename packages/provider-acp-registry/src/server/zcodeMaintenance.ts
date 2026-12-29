import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceResolverServices,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { AcpRegistrySettings } from "../settings.ts";

const DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const ZCODE_NPM_PACKAGE_NAME = "zcode-acp-server";

const ZcodePackageManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optional(Schema.String),
    version: Schema.optional(Schema.String),
  }),
);
const decodeZcodePackageManifest = Schema.decodeUnknownOption(ZcodePackageManifestSchema);

const zcodePackageResolver = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: ZCODE_NPM_PACKAGE_NAME,
  nativeUpdate: null,
});

export interface ResolvedZcodePackage {
  readonly commandPath: string;
  readonly realCommandPath: string;
  readonly version: string | null;
}

const readZcodePackageVersionFromRealPath = Effect.fn(
  "ZcodeMaintenance.readZcodePackageVersionFromRealPath",
)(function* (realPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let currentDir = path.dirname(realPath);
  for (let depth = 0; depth < 3; depth++) {
    const manifestPath = path.join(currentDir, "package.json");
    const raw = yield* fileSystem
      .readFileString(manifestPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (raw !== null) {
      const parsed = Option.getOrUndefined(decodeZcodePackageManifest(raw));
      if (parsed?.name === ZCODE_NPM_PACKAGE_NAME) {
        const version = parsed.version?.trim();
        return { matched: true as const, version: version ? version : null };
      }
      return { matched: false as const, version: null };
    }
    const parent = path.dirname(currentDir);
    if (parent === currentDir) break;
    currentDir = parent;
  }
  return { matched: false as const, version: null };
});

/**
 * Resolves the underlying npm-installed `zcode-acp-server` executable even when the instance
 * launches through a thin shell wrapper such as `~/.local/bin/zcode-acp-bridge`.
 */
export const resolveInstalledZcodePackage = Effect.fn(
  "ZcodeMaintenance.resolveInstalledZcodePackage",
)(function* (settings: Pick<AcpRegistrySettings, "commandPath">, env: NodeJS.ProcessEnv) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const configured = settings.commandPath.trim();
  const candidates: Array<string> = [];
  const pushUnique = (candidate: string | null | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed || candidates.includes(trimmed)) return;
    candidates.push(trimmed);
  };

  if (configured.length > 0) {
    const expanded = expandHomePath(configured, home);
    const resolvedConfigured =
      path.isAbsolute(expanded) || expanded.includes("/") || expanded.includes("\\")
        ? path.resolve(expanded)
        : yield* resolveCommandPath(expanded, { env });
    pushUnique(resolvedConfigured);
    if (resolvedConfigured) {
      const configuredDir = path.dirname(resolvedConfigured);
      pushUnique(path.join(configuredDir, "zcode-acp-server"));
      pushUnique(path.join(configuredDir, "zcode-acp"));
    }
  }

  pushUnique(yield* resolveCommandPath("zcode-acp-server", { env }));
  pushUnique(yield* resolveCommandPath("zcode-acp", { env }));
  pushUnique(path.join(home, ".local", "bin", "zcode-acp-server"));

  for (const candidate of candidates) {
    const realCommandPath = yield* fileSystem
      .realPath(candidate)
      .pipe(Effect.orElseSucceed(() => null));
    if (realCommandPath === null) continue;
    const manifest = yield* readZcodePackageVersionFromRealPath(realCommandPath);
    if (manifest.matched) {
      return {
        commandPath: candidate,
        realCommandPath,
        version: manifest.version,
      } satisfies ResolvedZcodePackage;
    }
  }
  return null;
});

export const readInstalledZcodePackageVersion = Effect.fn(
  "ZcodeMaintenance.readInstalledZcodePackageVersion",
)(function* (settings: Pick<AcpRegistrySettings, "commandPath">, env: NodeJS.ProcessEnv) {
  const installed = yield* resolveInstalledZcodePackage(settings, env);
  return installed?.version ?? null;
});

export const makeZcodeMaintenanceResolver = Effect.fn(
  "ZcodeMaintenance.makeZcodeMaintenanceResolver",
)(function* (input: {
  readonly settings: Pick<AcpRegistrySettings, "commandPath">;
  readonly env: NodeJS.ProcessEnv;
  readonly npmCacheDir: string;
}) {
  const services = yield* Effect.context<ProviderMaintenanceResolverServices>();
  const home = yield* HostProcess.HomeDirectory;
  return yield* makeCachedProviderMaintenanceResolution(
    Effect.gen(function* () {
      const installed = yield* resolveInstalledZcodePackage(input.settings, input.env);
      if (installed === null) {
        return makeManualOnlyProviderMaintenanceCapabilities({
          provider: DRIVER_KIND,
          packageName: ZCODE_NPM_PACKAGE_NAME,
        });
      }
      return yield* resolveProviderMaintenanceCapabilitiesEffect(zcodePackageResolver, {
        binaryPath: installed.commandPath,
        env: input.env,
        npmCacheDir: input.npmCacheDir,
      });
    }).pipe(
      Effect.provideContext(services),
      Effect.provideService(HostProcess.HomeDirectory, home),
    ),
  );
});

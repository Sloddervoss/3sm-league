import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pluginRoot = "tools/simhub-plugin/3SM.EnduranceConnector";
const plugin = readFileSync(`${pluginRoot}/EnduranceConnectorPlugin.cs`, "utf8");
const flagReader = readFileSync(`${pluginRoot}/SessionFlagReader.cs`, "utf8");
const contracts = readFileSync(`${pluginRoot}/TelemetryContracts.cs`, "utf8");
const settings = readFileSync(`${pluginRoot}/ConnectorSettings.cs`, "utf8");
const project = readFileSync(`${pluginRoot}/3SM.EnduranceConnector.csproj`, "utf8");
const bridge = readFileSync("tools/simhub-bridge/server.mjs", "utf8");
const schema = JSON.parse(readFileSync("contracts/simhub-telemetry.v2.schema.json", "utf8"));

const assertQueuedV3 = (source: string) => {
  // 25424674 binds the queued frame to the producer identity captured at send time.
  const update = source.split("public void DataUpdate(PluginManager pluginManager, ref GameData data)")[1]
    .split("public void End(PluginManager pluginManager)")[0];
  expect(update).toContain("if (_observationHost != null) producerIdentity = _observationHost.Snapshot()");
  expect(update).toContain("Task.Run(async () => await SendV3Async(envelope, endpoint, token, producerIdentity, _shutdown.Token).ConfigureAwait(false))");
  expect(source).toContain("ObservationProducerIdentity identity, CancellationToken cancellationToken)");
};

const assertPairingLifecycle = (source: string) => {
  const pairing = source.split("public Task<bool> PairAsync(string code)")[1]
    .split("private void ForgetUnprovenAuthorization()")[0];
  expect(pairing).toContain("Task.Run(async () => await PairWithHostAsync(code, _shutdown.Token).ConfigureAwait(false))");
  expect(pairing).toContain("_observationHost.TransitionAsync(async cancel =>");
  expect(pairing).toContain("await PairCoreAsync(code, cancel).ConfigureAwait(false)");
  expect(pairing).toContain("return result.Committed");
  // End must not block SimHub's UI; disposal follows actual transport/host settlement.
  const end = source.split("public void End(PluginManager pluginManager)")[1].split("private void InitMeasurementLayer()")[0];
  expect(end).toContain("_observationHost.Stop()");
  expect(end).toContain("_shutdown.Cancel()");
  expect(end).toContain("_observationHost.Settlement");
  expect(end).toContain("await Task.WhenAll(activeSend, activePairing, owned).ConfigureAwait(false)");
  expect(end).toContain("_http.Dispose()");
  expect(end).toContain("_shutdown.Dispose()");
  expect(end.indexOf("_http.Dispose()")).toBeGreaterThan(end.indexOf("await Task.WhenAll"));
  expect(end.indexOf("_shutdown.Dispose()")).toBeGreaterThan(end.indexOf("await Task.WhenAll"));
  expect(source).not.toContain("Task.WaitAll");
  expect(end).not.toMatch(/\.Wait\s*\(|\.Result\b|GetAwaiter\(\)\.GetResult\(/);
};

describe("3SM SimHub connector spike contract", () => {
  it("targets the documented SimHub plugin shape on .NET Framework 4.8", () => {
    expect(project).toContain("<TargetFrameworkVersion>v4.8</TargetFrameworkVersion>");
    expect(project).toContain("SimHub.Plugins.dll");
    expect(project).toContain("GameReaderCommon.dll");
    expect(plugin).toContain("IPlugin, IDataPlugin, IWPFSettingsV2");
    expect(plugin).toContain("public void DataUpdate(PluginManager pluginManager, ref GameData data)");
    assertQueuedV3(plugin);
    // De kerntelemetrie komt uit de SimHub SDK. De vlaggenmodule (0.5.6.0) leest daarnaast
    // bewust spel-specifieke ruwe paden, net als DNR — die horen daar thuis, niet in de
    // telemetrieroute, en het aantal ruwe lezers in de plugin blijft begrensd.
    expect(plugin).toContain("snapshot.PlayerName");
    expect(flagReader).toContain("SessionFlags");
    // De meetlaag leest sinds 0.7.2.0 ook ruwe kanalen (OnPitRoad, PitSvFlags, brandstof).
      // De grens blijft bestaan als rem op verspreide lezers, maar is verhoogd naar het
      // werkelijke aantal; een verdere stijging moet bewust worden beoordeeld.
      expect((plugin.match(/GameRawData/g) ?? []).length).toBeLessThanOrEqual(14);
    expect(plugin).not.toContain("async void DataUpdate");
  });

  it("uses central HTTPS with protected credentials and keeps loopback as fallback", () => {
    expect(settings).toContain('RelayBaseUrl = "https://api.3stripemotorsport.cc/functions/v1"');
    expect(settings).toContain("UseCentralRelay = false");
    expect(settings).toContain("SchemaVersion = 0");
    expect(settings).toContain("DeviceTokenProtected");
    expect(plugin).toContain("ProtectedData.Protect");
    expect(plugin).toContain("DataProtectionScope.CurrentUser");
    expect(plugin).toContain('ProductionRelayBaseUrl = "https://api.3stripemotorsport.cc/functions/v1"');
    expect(plugin).toContain("AllowAutoRedirect = false");
    assertPairingLifecycle(plugin);
    expect(plugin).toContain("lock (_settingsGate)");
    expect(plugin).not.toContain("Settings.RelayBaseUrl");
    expect(plugin).toContain("baseUri.IsLoopback");
    expect(plugin).toContain('new Uri(baseUri, "/v1/telemetry")');
    expect(plugin).not.toContain("supabase");
    expect(plugin).not.toContain("adjust_future_stints");
    expect(plugin).toContain("_deviceToken = UnprotectToken");
    expect(plugin).toContain("CancellationTokenSource");
    expect(plugin).toContain("lock (_sendGate)");
    expect(plugin).toContain("Settings.SchemaVersion < 4");
    expect(plugin).toContain("IsGuid(result.DeviceId)");
    expect(plugin).toContain("Guid.TryParseExact");
    expect(plugin).toContain("IsDeviceToken");
    expect(plugin).toContain("HttpCompletionOption.ResponseHeadersRead");
    expect(plugin).toContain("ReadBoundedResponseAsync");
    expect(plugin).toContain("cancellationToken.ThrowIfCancellationRequested()");
  });

  it("rejects loss of the queued producer identity", () => {
    assertQueuedV3(plugin);
    for (const [before, after] of [
      ["producerIdentity = _observationHost.Snapshot()", "producerIdentity = null"],
      ["token, producerIdentity, _shutdown.Token", "token, _shutdown.Token"],
    ]) {
      expect(plugin).toContain(before);
      expect(() => assertQueuedV3(plugin.replace(before, after))).toThrow();
    }
  });

  it("rejects bypassed pairing transitions, blocking shutdown and premature disposal", () => {
    assertPairingLifecycle(plugin);
    for (const [before, after] of [
      ["PairWithHostAsync(code, _shutdown.Token)", "PairCoreAsync(code, _shutdown.Token)"],
      ["_observationHost.TransitionAsync(async cancel =>", "UnfencedTransitionAsync(async cancel =>"],
      ["Task.WhenAll(activeSend, activePairing, owned)", "Task.WhenAll(activeSend, activePairing)"],
      ["await Task.WhenAll", "Task.WaitAll"],
      ["_shutdown.Cancel();", "_http.Dispose(); _shutdown.Cancel();"],
      ["_shutdown.Cancel();", "_shutdown.Dispose(); _shutdown.Cancel();"],
    ]) {
      expect(plugin).toContain(before);
      expect(() => assertPairingLifecycle(plugin.replace(before, after))).toThrow();
    }
  });

  it("keeps the C# DataMember names aligned with protocol v1", () => {
    const telemetryContracts = contracts.split("public sealed class PairingRequest")[0];
    const names = [...telemetryContracts.matchAll(/DataMember\(Name = "([^"]+)"/g)].map((match) => match[1]);
    const expected = [
      ...schema.required,
      ...schema.properties.source.required,
      ...schema.properties.race.required,
      ...schema.properties.telemetry.required,
    ];
    expect(new Set(names)).toEqual(new Set(expected));
    expect(schema.properties.protocolVersion.enum).toContain(2);
    expect(schema.properties.source.properties.connectorId.maxLength).toBe(120);
    expect(schema.properties.source.properties.simHubVersion.maxLength).toBe(60);
    expect(schema.properties.telemetry.properties.sessionTimeSeconds.maximum).toBe(604800);
  });

  it("keeps the one-time pairing response separate from telemetry", () => {
    const pairingRequest = contracts.split("public sealed class PairingRequest")[1].split("public sealed class PairingResponse")[0];
    const pairingResponse = contracts.split("public sealed class PairingResponse")[1];
    for (const name of ["action", "code", "connectorId", "deviceName"]) {
      expect(pairingRequest).toContain(`DataMember(Name = "${name}"`);
    }
    for (const name of ["paired", "deviceToken", "deviceId", "ownerUserId", "error"]) {
      expect(pairingResponse).toContain(`DataMember(Name = "${name}"`);
    }
    expect(pairingResponse).not.toContain('DataMember(Name = "raceId"');
    expect(pairingResponse).not.toContain('DataMember(Name = "teamId"');
  });

  it("protects the local bridge with auth, size and replay guards", () => {
    expect(bridge).toContain("payload is groter dan 32 KB");
    expect(bridge).toContain("ongeldig pairingtoken");
    expect(bridge).toContain("sequence is niet oplopend");
    expect(bridge).toContain("origin niet toegestaan");
    expect(bridge).not.toContain("0.0.0.0");
  });
});

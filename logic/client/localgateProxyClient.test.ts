import { describe, expect, it } from "vitest";
import { LocalgateProxyClient } from "./localgateProxyClient.ts";

describe("LocalgateProxyClient", () =>
{
  it("keeps the detached proxy on the current Node binary when already running on Node", () =>
  {
    const versions = { node: "24.0.0" } as NodeJS.ProcessVersions;
    expect(LocalgateProxyClient.proxyRuntime(versions, "C:\\Program Files\\nodejs\\node.exe"))
      .toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  it("spawns the detached proxy on node when a short-lived CLI command ran under Bun", () =>
  {
    const versions = { node: "24.0.0", bun: "1.4.5" } as unknown as NodeJS.ProcessVersions;
    expect(LocalgateProxyClient.proxyRuntime(versions, "C:\\tools\\bun.exe")).toBe("node");
  });
});

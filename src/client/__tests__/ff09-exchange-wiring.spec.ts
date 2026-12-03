import { describe, it, expect, vi } from "vitest";
import { EufyMega } from "../eufy-mega.js";
import type { CommandContext } from "../../model/capabilities/types.js";
import type { DeviceUserDirectory, Ff09SettingsReader } from "../../core/contracts.js";
import { DeviceType } from "../../model/device-types.js";

/**
 * The providers the facade binds a lock with: the `ff09` exchange goes over the device's own P2P session where it
 * has one and is not a standalone video lock, else over secure MQTT; the cloud's local-user records go to the
 * device's own serial and its station's. Transports and the registry are stubbed; only the facade's wiring runs.
 */
const SN = "T85L0K0000000000";
const ADMIN = "0".repeat(40);

function ctx(hasP2p: boolean): CommandContext {
  return { channel: 0, codec: "lock", serial: SN, paramIds: new Set(), adminUserId: ADMIN, hasP2p };
}

function facade(deviceType: number = DeviceType.LOCK_85L0) {
  const eufy = new EufyMega({ email: "t@example.com", password: "x" });
  const internals = eufy as unknown as {
    mqtt: { exchangeFf09: (...a: unknown[]) => Promise<unknown> };
    p2p: { exchangeFf09: (...a: unknown[]) => Promise<unknown> };
    registry: { require: (sn: string) => unknown };
    mega: {
      addDeviceLocalUser: (...a: unknown[]) => Promise<unknown>;
      saveDevicePassword: (...a: unknown[]) => Promise<unknown>;
      deleteDeviceLocalUser: (...a: unknown[]) => Promise<unknown>;
    };
    ff09SettingsReaderFor(sn: string, c: CommandContext): Ff09SettingsReader | undefined;
    deviceUsersFor(sn: string, c: CommandContext): DeviceUserDirectory;
  };
  vi.spyOn(internals.registry, "require").mockReturnValue({ sn: SN, raw: { device_type: deviceType } });
  return { eufy, internals };
}

describe("facade ff09 exchange + device-user wiring", () => {
  it.each([
    ["over MQTT on a lock with no P2P endpoint", DeviceType.LOCK_85L0, false, "mqtt"],
    ["over MQTT on a standalone T85V0, which has a P2P endpoint", DeviceType.LOCK_85V0, true, "mqtt"],
    ["over P2P on a Smart Lock C220", DeviceType.LOCK_8506, true, "p2p"],
  ] as const)("sends the exchange with the device identity %s", async (_name, deviceType, hasP2p, wire) => {
    const { internals } = facade(deviceType);
    const sent = { status: 0, fields: new Map() };
    const mqtt = vi.spyOn(internals.mqtt, "exchangeFf09").mockResolvedValue(sent);
    const p2p = vi.spyOn(internals.p2p, "exchangeFf09").mockResolvedValue(sent);

    await internals.ff09SettingsReaderFor(SN, ctx(hasP2p))!.exchange!(0x24, 6012, [Buffer.from([4])]);

    const [used, other] = wire === "mqtt" ? [mqtt, p2p] : [p2p, mqtt];
    expect(used).toHaveBeenCalledWith(SN, {
      adminUserId: ADMIN,
      deviceSn: SN,
      commandCode: 0x24,
      apiCommand: 6012,
      fields: [Buffer.from([4])],
    });
    expect(other).not.toHaveBeenCalled();
  });

  it.each([
    ["an MQTT failure on a lock with no P2P endpoint", DeviceType.LOCK_85L0, false, "mqtt"],
    ["a P2P failure on a Smart Lock C220", DeviceType.LOCK_8506, true, "p2p"],
  ] as const)("rejects as it is on %s, without trying the other transport", async (_name, deviceType, hasP2p, wire) => {
    const { internals } = facade(deviceType);
    const failure = new Error("no ff09 0x2c reply");
    const mqtt = vi.spyOn(internals.mqtt, "exchangeFf09");
    const p2p = vi.spyOn(internals.p2p, "exchangeFf09");
    const [used, other] = wire === "mqtt" ? [mqtt, p2p] : [p2p, mqtt];
    used.mockRejectedValue(failure);

    await expect(internals.ff09SettingsReaderFor(SN, ctx(hasP2p))!.exchange!(0x2c, 6012, [])).rejects.toBe(failure);
    expect(other).not.toHaveBeenCalled();
  });

  it("names a covering station's serial, and none for a device that is its own station", async () => {
    const { internals } = facade();
    const add = vi.spyOn(internals.mega, "addDeviceLocalUser").mockResolvedValue({ shortUserId: "0002" });

    await internals.deviceUsersFor(SN, { ...ctx(false), stationSerial: "T8030K0000000000" }).addUser("Guest");

    expect(add).toHaveBeenCalledWith(SN, "T8030K0000000000", "Guest");
  });

  it("creates users, records passwords and removes users under the device's serial and station", async () => {
    const { internals } = facade();
    const add = vi.spyOn(internals.mega, "addDeviceLocalUser").mockResolvedValue({ shortUserId: "0002" });
    const save = vi.spyOn(internals.mega, "saveDevicePassword").mockResolvedValue(undefined);
    const users = internals.deviceUsersFor(SN, ctx(false));

    await expect(users.addUser("Guest")).resolves.toEqual({ shortUserId: "0002" });
    const password = { passwordId: "0002", passwordType: 1, schedule: "{}" };
    await users.savePassword("0002", password);

    const remove = vi.spyOn(internals.mega, "deleteDeviceLocalUser").mockResolvedValue(undefined);
    await users.deleteUser("0002");

    expect(add).toHaveBeenCalledWith(SN, "", "Guest");
    expect(save).toHaveBeenCalledWith(SN, "", "0002", password);
    expect(remove).toHaveBeenCalledWith(SN, "", "0002");
  });
});

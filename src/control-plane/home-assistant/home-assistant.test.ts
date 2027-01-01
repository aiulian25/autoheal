import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeHomeAssistant } from "../../../test/fakes/fake-home-assistant.js";
import { startTestControlPlane, type TestClient, type TestControlPlane } from "../../../test/support/control-plane.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { API_ROUTES, apiPath, type HomeAssistantView, type OverviewView } from "../../shared/api.js";
import { HOME_ASSISTANT_LIMITS, HOME_ASSISTANT_MESSAGES } from "../../shared/constants.js";
import { HomeAssistantClient, type HomeAssistantLimits, type ReadCommand } from "./home-assistant-client.js";
import type { StateEntry } from "./home-assistant-entries.js";
import { HomeAssistantInventory } from "./home-assistant-inventory.js";

const QUICK_RETRIES = {
  firstRetryMilliseconds: 10,
  longestRetryMilliseconds: 20,
  registryRefreshMilliseconds: 60_000,
  registrySettleMilliseconds: 10,
};

async function eventually(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not met in time");
}

/** A small house: a Zigbee mesh, a smoke alarm on MQTT, and devices of systems HA already watches. */
function furnish(home: FakeHomeAssistant) {
  home.areas.push({ area_id: "kitchen", name: "Kitchen" }, { area_id: "server_room", name: "Server Room" });
  const zigbee = (ieee: string): [string, string][] => [["zha", ieee]];
  home.addDevice({
    id: "coordinator",
    name: "Zigbee",
    model: "CC2652",
    identifiers: zigbee("00:00:5e:00:53:22:1f:b1"),
  });
  home.addDevice({
    id: "fridge-plug",
    name: "Kitchen Fridge Plug",
    model: "S60ZBTPG",
    area_id: "kitchen",
    identifiers: zigbee("00:00:5e:00:53:21:ff:ff"),
    via_device_id: "coordinator",
  });
  home.addEntity("fridge-plug", "zha", "switch.kitchen_fridge_plug", "on");
  // Renamed by its owner: found by its unique id, not its entity id.
  home.addEntity(
    "fridge-plug",
    "zha",
    "sensor.fridge_link",
    "78",
    {},
    { unique_id: "00:00:5e:00:53:21:ff:ff-1-0-lqi" },
  );
  home.addDevice({
    id: "kitchen-temp",
    name: "Kitchen Temp",
    name_by_user: "Kitchen Thermometer",
    model: "SNZB-02D",
    area_id: "kitchen",
    identifiers: zigbee("00:00:5e:00:53:23:00:6f"),
    via_device_id: "coordinator",
  });
  home.addEntity("kitchen-temp", "zha", "sensor.kitchen_temp_battery", "20.0", { device_class: "battery" });
  home.addEntity("kitchen-temp", "zha", "sensor.kitchen_temp_lqi", "35", {}, { translation_key: "lqi" });
  home.addEntity("kitchen-temp", "zha", "sensor.kitchen_temp_temperature", "21.4", { device_class: "temperature" });

  home.addDevice({
    id: "kitchen-co",
    name: "Kitchen CO",
    model: "XC01-M",
    area_id: "kitchen",
    identifiers: [["mqtt", "co"]],
  });
  home.addEntity("kitchen-co", "mqtt", "binary_sensor.kitchen_co", "off", { device_class: "carbon_monoxide" });
  home.addEntity("kitchen-co", "mqtt", "binary_sensor.kitchen_co_heat", "off", { device_class: "heat" });
  home.addEntity("kitchen-co", "mqtt", "binary_sensor.kitchen_co_battery", "on", { device_class: "battery" });
  home.addEntity("kitchen-co", "mqtt", "binary_sensor.kitchen_co_fault", "off", { device_class: "problem" });
  home.addEntity("kitchen-co", "mqtt", "binary_sensor.kitchen_co_online", "on", { device_class: "connectivity" });

  home.addDevice({ id: "commafeed", name: "CommaFeed" });
  home.addEntity("commafeed", "uptime_kuma", "sensor.commafeed_status", "down", { friendly_name: "CommaFeed Status" });
  home.addDevice({ id: "mini", name: "Mini", area_id: "server_room" });
  home.addEntity("mini", "ping", "sensor.mini_cpu", "unavailable");
  home.addEntity("mini", "ping", "sensor.mini_memory", "unavailable");
  home.addDevice({ id: "ds224", name: "DS224" });
  home.addEntity("ds224", "synology_dsm", "update.ds923_dsm_update", "on");
  home.addEntity("ds224", "synology_dsm", "binary_sensor.ds923_security", "off", { device_class: "problem" });
  home.addDevice({ id: "lamp", name: "Desk lamp" });
  home.addEntity("lamp", "tplink", "light.desk_lamp", "off");
}

/** Home Assistant's own box, as the real one reports it on 24 October 2026: System Monitor and the Supervisor. */
function furnishBox(home: FakeHomeAssistant) {
  home.addDevice({ id: "monitor", name: "System Monitor" });
  const monitor = (uniqueId: string, entityId: string, state: string, attributes: Record<string, string> = {}) =>
    home.addEntity("monitor", "systemmonitor", entityId, state, attributes, { unique_id: uniqueId });
  // Renamed by its owner: found by its unique id.
  monitor("processor_use", "sensor.box_cpu", "3", { unit_of_measurement: "%" });
  monitor("memory_use_percent", "sensor.system_monitor_memory_usage", "20.6", { unit_of_measurement: "%" });
  monitor("disk_use_percent", "sensor.system_monitor_disk_usage", "5.0", { unit_of_measurement: "%" });
  monitor("disk_use_percent_config", "sensor.system_monitor_disk_usage_config", "9.0", { unit_of_measurement: "%" });
  monitor("processor_temperature", "sensor.system_monitor_processor_temperature", "46.0");
  monitor("load_1m", "sensor.system_monitor_load_1_min", "0.14");
  monitor("load_5m", "sensor.system_monitor_load_5_min", "0.22");
  monitor("load_15m", "sensor.system_monitor_load_15_min", "0.23");
  monitor("last_boot", "sensor.system_monitor_uptime", "2026-10-13T11:23:43+00:00");
  // As System Monitor ships them: there, but off.
  for (const direction of ["in", "out"]) {
    home.addDisabledEntity("monitor", "systemmonitor", `sensor.system_monitor_network_throughput_${direction}_enp2s0`, {
      unique_id: `throughput_network_${direction}_enp2s0`,
    });
  }
  home.addDisabledEntity("monitor", "systemmonitor", "sensor.system_monitor_memory_use", { unique_id: "memory_use" });
  home.addDisabledEntity("monitor", "systemmonitor", "sensor.system_monitor_disk_use", { unique_id: "disk_use" });
  home.addDevice({ id: "core", name: "Home Assistant Core", identifiers: [["hassio", "core"]] });
  const update = (id: string, platform: string, uniqueId: string, state: string, versions: Record<string, string>) =>
    home.addEntity(id, platform, `update.${uniqueId}`, state, versions, { unique_id: uniqueId });
  update("core", "hassio", "home_assistant_core_version_latest", "on", {
    title: "Home Assistant Core",
    installed_version: "2026.10.2",
    latest_version: "2026.10.3",
    release_url: "https://www.home-assistant.io/changelogs/core-2026.10/#2026103",
  });
  update("core", "hassio", "home_assistant_os_version_latest", "off", {
    title: "Home Assistant Operating System",
    installed_version: "18.3",
    latest_version: "18.3",
  });
  update("core", "hassio", "home_assistant_supervisor_version_latest", "off", {
    title: "Home Assistant Supervisor",
    installed_version: "2026.10.3",
    latest_version: "2026.10.3",
  });
  // Its release link is no web address: it is left out.
  update("core", "hacs", "button_card_update", "on", {
    title: "button-card",
    installed_version: "v4.1.2",
    latest_version: "v4.2.0",
    release_url: "javascript:alert(1)",
  });
  // A device's firmware is the device's, not the box's.
  update("fridge-plug", "zha", "fridge_plug_firmware", "on", { title: "Fridge plug firmware" });
}

describe("the Home Assistant inventory", () => {
  let home: FakeHomeAssistant;
  let inventory: HomeAssistantInventory;

  beforeEach(async () => {
    home = await FakeHomeAssistant.start();
    furnish(home);
    inventory = new HomeAssistantInventory(
      new HomeAssistantClient({ url: home.url(), token: home.token }),
      QUICK_RETRIES,
    );
    await inventory.connect();
  });

  afterEach(async () => {
    inventory.stop();
    await home.close();
  });

  it("maps the Zigbee mesh: coordinator, routers and battery devices, by area", () => {
    const { status, zigbee } = inventory.view();
    expect(status).toMatchObject({ configured: true, connected: true, version: "2026.10.2", error: null });
    expect(zigbee.map(({ name, area, role }) => [name, area, role])).toEqual([
      ["Zigbee", null, "coordinator"],
      ["Kitchen Fridge Plug", "Kitchen", "router"],
      ["Kitchen Thermometer", "Kitchen", "end_device"],
    ]);
    expect(zigbee[1]).toMatchObject({ available: true, batteryPercent: null, linkQuality: 78 });
    expect(zigbee[2]).toMatchObject({ available: true, batteryPercent: 20, linkQuality: 35, problems: ["weak_link"] });
    expect(zigbee[2]!.lastSeen).toBeGreaterThan(0);
    expect(zigbee[0]).toMatchObject({ available: null, lastSeen: null });
  });

  it("takes no state change that is not one, keeping what it shows readable and its connection up", async () => {
    home.fire("state_changed", undefined);
    home.fire("state_changed", { entity_id: "sensor.half" });
    home.fire("state_changed", { entity_id: "sensor.odd", new_state: { entity_id: "sensor.odd", attributes: {} } });
    home.setState("switch.kitchen_fridge_plug", "unavailable");
    home.setState("sensor.fridge_link", "unavailable");

    await eventually(() => inventory.view().zigbee[1]!.available === false);
    expect(inventory.view().status).toMatchObject({ connected: true, error: null });
    expect(inventory.summary().zigbee).toMatchObject({ unavailable: 1 });
  });

  it("keeps its connection when a listener throws, as nothing thrown may reach the socket", async () => {
    const client = new HomeAssistantClient({ url: home.url(), token: home.token });
    await client.connect(() => undefined);
    await client.subscribe("autoheal_drill", () => {
      throw new Error("listener broke");
    });

    home.fire("autoheal_drill", {});

    expect(Array.isArray(await client.command("get_states"))).toBe(true);
    client.close();
  });

  it("leaves out a state that is not one when it reads them all, and keeps the rest", async () => {
    home.states.set("sensor.broken", null as never);
    const reading = new HomeAssistantInventory(
      new HomeAssistantClient({ url: home.url(), token: home.token }),
      QUICK_RETRIES,
    );
    await reading.connect();

    expect(reading.view().status).toMatchObject({ connected: true });
    expect(reading.view().zigbee.map(({ name }) => name)).toEqual(inventory.view().zigbee.map(({ name }) => name));
    reading.stop();
  });

  // A second inventory, connecting now: it reads Home Assistant as it stands.
  const readAfresh = async () => {
    const reading = new HomeAssistantInventory(
      new HomeAssistantClient({ url: home.url(), token: home.token }),
      QUICK_RETRIES,
    );
    await reading.connect();
    return reading;
  };

  it("leaves out an area, a device or an entity that is not one when it reads its registries, and keeps the rest", async () => {
    home.areas.push(null as never, { area_id: "attic" } as never);
    home.devices.push(null as never, { id: 7, name: "Numbered" } as never);
    home.entities.push(null as never, { entity_id: "sensor.half", device_id: "fridge-plug" } as never);
    const reading = await readAfresh();
    try {
      expect(reading.view().status).toMatchObject({ connected: true, error: null });
      const { zigbee, safety, watched, system } = inventory.view();
      expect(reading.view()).toMatchObject({ zigbee, safety, watched, system });
    } finally {
      reading.stop();
    }
  });

  it("reads a unique id Home Assistant kept as a number, and a field it left out as one it left empty", async () => {
    home.devices.push({ id: "bare-plug", identifiers: [["zha", "00:00:5e:00:53:24:00:01"]] } as never);
    home.entities.push({
      entity_id: "switch.bare_plug",
      device_id: "bare-plug",
      platform: "zha",
      unique_id: 4711,
    } as never);
    home.setState("switch.bare_plug", "on");
    const reading = await readAfresh();
    try {
      expect(reading.view().zigbee.find(({ id }) => id === "bare-plug")).toMatchObject({
        name: "bare-plug",
        area: null,
        manufacturer: null,
        model: null,
        role: "router",
        available: true,
        linkQuality: null,
      });
    } finally {
      reading.stop();
    }
  });

  it("takes an attribute that is not what Home Assistant's own are for one that is not there, and keeps its state", async () => {
    furnishBox(home);
    home.addEntity("core", "hacs", "update.numbered_card", "on", { title: 42, installed_version: 4 } as never, {
      unique_id: "numbered_card_update",
    });
    const reading = await readAfresh();
    try {
      expect(reading.view().system.updates.map(({ title, installed }) => [title, installed])).toEqual([
        ["Home Assistant Core", "2026.10.2"],
        ["button-card", "v4.1.2"],
        ["update.numbered_card", null],
      ]);
    } finally {
      reading.stop();
    }
  });

  it("says so when Home Assistant answers with something that is not a list, and keeps what it last read", async () => {
    const before = inventory.view().zigbee;
    Object.assign(home, { areas: { kitchen: "Kitchen" } });
    home.fire("area_registry_updated", {});

    await eventually(() => inventory.view().status.error !== null);
    expect(inventory.view().status.error).toBe(HOME_ASSISTANT_MESSAGES.notAList("config/area_registry/list"));
    expect(inventory.view().zigbee).toEqual(before);
  });

  it("reads its log record by record, a part that is not what Home Assistant's own are being one that is not there", async () => {
    home.logRecords.push(
      { name: "homeassistant.components.zha", message: ["Device left the network"], level: "ERROR", count: 3 },
      { name: "custom_components.odd", message: "one line, not a list of them", source: "odd.py", count: "many" },
      null,
    );

    expect(await inventory.systemLog()).toEqual([
      { name: "homeassistant.components.zha", message: ["Device left the network"], level: "ERROR", count: 3 },
      { name: "custom_components.odd" },
    ]);
  });

  it("follows Home Assistant live: a device dropping off the mesh shows at once", async () => {
    home.setState("switch.kitchen_fridge_plug", "unavailable");
    home.setState("sensor.fridge_link", "unavailable");
    await eventually(() => inventory.view().zigbee[1]!.available === false);
    expect(inventory.summary().zigbee).toEqual({ total: 2, unavailable: 1, lowBattery: 0, weakLink: 1 });
  });

  it("keeps a change that arrives while the full state list loads, instead of the older list", async () => {
    home.whileAnsweringStates = () => {
      home.whileAnsweringStates = null;
      home.setState("switch.kitchen_fridge_plug", "unavailable");
      home.setState("sensor.fridge_link", "unavailable");
    };
    home.dropConnections();
    await eventually(() => inventory.view().status.connected && inventory.view().zigbee[1]!.available === false);
  });

  it("passes on each state as it is read at a connect and as it changes, whatever its listener does", async () => {
    const seen: string[] = [];
    home.setState("input_text.autoheal_answers", "autoheal heard a 1");
    const listening = new HomeAssistantInventory(
      new HomeAssistantClient({ url: home.url(), token: home.token }),
      QUICK_RETRIES,
      Date.now,
      (state) => {
        seen.push(`${state.entity_id}=${state.state}`);
        if (state.entity_id === "input_text.broken") throw new Error("a listener that fails");
      },
    );
    await listening.connect();
    expect(seen).toContain("input_text.autoheal_answers=autoheal heard a 1");
    home.setState("input_text.broken", "x");
    home.setState("input_text.autoheal_answers", "autoheal later a 2");
    await eventually(() => seen.includes("input_text.autoheal_answers=autoheal later a 2"));
    expect(listening.view().status.connected).toBe(true);
    listening.stop();
  });

  it("reads the safety devices' own alarm, battery, fault and online sensors", () => {
    expect(inventory.view().safety).toEqual([
      {
        id: "kitchen-co",
        name: "Kitchen CO",
        area: "Kitchen",
        model: "XC01-M",
        available: true,
        alarm: false,
        online: true,
        batteryLow: true,
        fault: false,
        problems: ["battery_low"],
      },
    ]);
  });

  describe("a safety device whose alarm sensor gives no reading", () => {
    const co = () => inventory.view().safety[0]!;

    it.each(["unavailable", "unknown"])(
      "is not known to be quiet when that sensor is %s, though its battery, fault and connection read as fine",
      async (state) => {
        home.setState("binary_sensor.kitchen_co_battery", "off");
        home.setState("binary_sensor.kitchen_co", state);

        await eventually(() => co().alarm === null);

        expect(co()).toMatchObject({ available: true, alarm: null, online: true, batteryLow: false, fault: false });
        expect(co().problems).toEqual(["alarm_not_read"]);
        expect(inventory.summary().safety).toMatchObject({ total: 1, problems: 1 });
      },
    );

    // FIX-092: a state that is gone is not a state that says off.
    const stateGone = (entityId: string) => {
      const old = home.states.get(entityId) ?? null;
      home.states.delete(entityId);
      home.fire("state_changed", { entity_id: entityId, old_state: old, new_state: null });
    };

    it("is not known to be quiet when that sensor's state is taken away, though another of its alarms says off", async () => {
      home.setState("binary_sensor.kitchen_co_battery", "off");
      await eventually(() => co().problems.length === 0);

      stateGone("binary_sensor.kitchen_co");

      await eventually(() => co().alarm === null);
      expect(co().problems).toEqual(["alarm_not_read"]);
    });

    it("stays listed, as not read, when every one of its alarm states is taken away, and through a new connection", async () => {
      home.setState("binary_sensor.kitchen_co_battery", "off");
      stateGone("binary_sensor.kitchen_co");
      stateGone("binary_sensor.kitchen_co_heat");
      await eventually(() => inventory.view().safety[0]?.alarm === null);

      home.dropConnections();
      await eventually(() => !inventory.isConnected());
      await inventory.connect();

      expect(inventory.view().safety).toHaveLength(1);
      expect(co()).toMatchObject({ alarm: null, problems: ["alarm_not_read"] });
    });

    it("is quiet again once the sensor that went away says off", async () => {
      home.setState("binary_sensor.kitchen_co_battery", "off");
      stateGone("binary_sensor.kitchen_co");
      await eventually(() => co().alarm === null);

      home.setState("binary_sensor.kitchen_co", "off", { device_class: "carbon_monoxide" });

      await eventually(() => co().alarm === false);
      expect(co().problems).toEqual([]);
    });

    it("no longer counts a sensor Home Assistant has removed, and reads the device by the alarm it still has", async () => {
      stateGone("binary_sensor.kitchen_co");
      await eventually(() => co().alarm === null);

      home.entities.splice(
        0,
        home.entities.length,
        ...home.entities.filter(({ entity_id }) => entity_id !== "binary_sensor.kitchen_co"),
      );
      home.fire("entity_registry_updated", { action: "remove", entity_id: "binary_sensor.kitchen_co" });

      await eventually(() => co().alarm === false);
      expect(co().problems).not.toContain("alarm_not_read");
    });

    it("is quiet again once the sensor says off", async () => {
      home.setState("binary_sensor.kitchen_co_battery", "off");
      home.setState("binary_sensor.kitchen_co", "unavailable");
      await eventually(() => co().alarm === null);

      home.setState("binary_sensor.kitchen_co", "off");

      await eventually(() => co().alarm === false);
      expect(co().problems).toEqual([]);
    });

    it("sounds when another alarm sensor of it is on, whatever the first does not say", async () => {
      home.setState("binary_sensor.kitchen_co", "unavailable");
      home.setState("binary_sensor.kitchen_co_heat", "on");

      await eventually(() => co().alarm === true);

      expect(co().problems).toContain("alarm");
      expect(co().problems).not.toContain("alarm_not_read");
    });

    it("says only that the device is unavailable when none of it reads", async () => {
      for (const entity of ["", "_heat", "_battery", "_fault", "_online"])
        home.setState(`binary_sensor.kitchen_co${entity}`, "unavailable");

      await eventually(() => co().available === false);

      expect(co()).toMatchObject({ alarm: null, problems: ["unavailable"] });
    });
  });

  it("shows what HA already watches, with each device's problems and pending updates", () => {
    const watched = inventory.view().watched;
    expect(watched.map(({ integration, name }) => `${integration}/${name}`)).toEqual([
      "ping/Mini",
      "synology_dsm/DS224",
      "uptime_kuma/CommaFeed",
    ]);
    expect(watched[0]).toMatchObject({ available: false, problems: [], area: "Server Room" });
    expect(watched[1]).toMatchObject({ available: true, problems: [], updatesAvailable: 1 });
    expect(watched[2]!.problems).toEqual([{ entity: "CommaFeed Status", problem: "down" }]);
  });

  it("reads its own box from System Monitor and the Supervisor, by unique ids, and knows which sensors are off", async () => {
    furnishBox(home);
    home.dropConnections();
    await eventually(() => inventory.view().status.connected && inventory.view().system.monitored);
    const { system, entities } = inventory.view();
    expect(system).toMatchObject({
      monitored: true,
      cpuPercent: 3,
      temperatureCelsius: 46,
      loadAverage: [0.14, 0.22, 0.23],
      memoryPercent: 20.6,
      diskPercent: 5,
      memory: null,
      disk: null,
      network: null,
      networkOff: true,
      bootedAt: Date.parse("2026-10-13T11:23:43Z"),
      operatingSystem: "18.3",
      supervisor: "2026.10.3",
      updates: [
        {
          title: "Home Assistant Core",
          installed: "2026.10.2",
          latest: "2026.10.3",
          releaseUrl: "https://www.home-assistant.io/changelogs/core-2026.10/#2026103",
        },
        { title: "button-card", installed: "v4.1.2", latest: "v4.2.0", releaseUrl: null },
      ],
    });
    expect(system.reportedAt).toBeGreaterThan(0);
    expect(entities).toBeGreaterThan(20);
  });

  it("hears at once when sensors are turned on in Home Assistant, and gives sizes as used of the whole", async () => {
    furnishBox(home);
    home.dropConnections();
    await eventually(() => inventory.view().status.connected && inventory.view().system.networkOff);

    // As the owner did on 24 October: the network throughput sensors, memory use and disk use turned on.
    home.enableEntity("sensor.system_monitor_network_throughput_in_enp2s0", "0.051", { unit_of_measurement: "MB/s" });
    home.enableEntity("sensor.system_monitor_network_throughput_out_enp2s0", "0.012", { unit_of_measurement: "MB/s" });
    home.enableEntity("sensor.system_monitor_memory_use", "3311.3", { unit_of_measurement: "MiB" });
    home.enableEntity("sensor.system_monitor_disk_use", "22.4", { unit_of_measurement: "GiB" });
    await eventually(() => inventory.view().system.network !== null);
    const { system } = inventory.view();
    expect(system.network).toEqual({ name: "enp2s0", receiveBytesPerSecond: 51_000, transmitBytesPerSecond: 12_000 });
    expect(system.networkOff).toBe(false);
    expect(system.memory!.usedBytes).toBe(3311.3 * 1024 ** 2);
    expect(system.memory!.totalBytes).toBeCloseTo((3311.3 * 1024 ** 2 * 100) / 20.6);
    expect(system.disk!.totalBytes).toBeCloseTo((22.4 * 1024 ** 3 * 100) / 5);
    // Without a reconnect: the registries were read again once Home Assistant said they changed.
    expect(home.received.filter((type) => type === "get_states")).toHaveLength(2);
  });

  it("adds up the box's own network cards in bytes a second, leaving its bridges out", async () => {
    furnishBox(home);
    home.addDevice({ id: "monitor-network", name: "System Monitor" });
    const rate = (direction: string, card: string, value: string, unit: string) =>
      home.addEntity(
        "monitor-network",
        "systemmonitor",
        `sensor.throughput_${direction}_${card}`,
        value,
        { unit_of_measurement: unit },
        { unique_id: `throughput_network_${direction}_${card}` },
      );
    rate("in", "eth0", "1.5", "MB/s");
    rate("out", "eth0", "800", "kbit/s");
    rate("in", "docker0", "9", "MB/s");
    rate("in", "hassio", "9", "MB/s");
    home.dropConnections();
    await eventually(() => inventory.view().system.network !== null);
    expect(inventory.view().system).toMatchObject({
      network: { name: "eth0", receiveBytesPerSecond: 1_500_000, transmitBytesPerSecond: 100_000 },
      networkOff: false,
    });
  });

  it("sums it up for the overview, its box with it", () => {
    expect(inventory.summary()).toEqual({
      connected: true,
      version: "2026.10.2",
      system: inventory.view().system,
      entities: inventory.view().entities,
      unavailableEntities: 2,
      zigbee: { total: 2, unavailable: 0, lowBattery: 0, weakLink: 1 },
      safety: { total: 1, problems: 1 },
      watched: { total: 3, problems: 2 },
    });
  });

  it("only ever reads: anything else is refused before it is sent", async () => {
    const client = new HomeAssistantClient({ url: home.url(), token: home.token });
    await client.connect(() => undefined);
    await expect(client.command("call_service" as ReadCommand)).rejects.toThrow(/only reads/);
    client.close();
    expect(new Set(home.received)).toEqual(
      new Set([
        "subscribe_events",
        "get_states",
        "config/area_registry/list",
        "config/device_registry/list",
        "config/entity_registry/list",
      ]),
    );
  });

  it("reconnects and reloads after the connection drops", async () => {
    home.dropConnections();
    await eventually(() => !inventory.view().status.connected);
    home.setState("sensor.kitchen_temp_battery", "15.0");
    await eventually(() => inventory.view().status.connected);
    expect(inventory.view().zigbee[2]!.batteryPercent).toBe(15);
    expect(home.authAttempts).toBe(2);
  });

  it("fails fast, and keeps trying, when the server's certificate is not trusted", async () => {
    const impostor = await FakeHomeAssistant.start(home.token, "untrusted");
    const wary = new HomeAssistantInventory(
      new HomeAssistantClient({ url: impostor.url(), token: impostor.token }),
      QUICK_RETRIES,
    );
    await wary.connect();
    expect(wary.view().status).toMatchObject({ connected: false, error: expect.stringMatching(/trusted CA/) });
    expect(impostor.authAttempts).toBe(0);
    wary.stop();
    await impostor.close();
  });

  it("stops trying when the token is refused, so Home Assistant has no reason to ban the address", async () => {
    const refused = new HomeAssistantInventory(
      new HomeAssistantClient({ url: home.url(), token: "not-the-token" }),
      QUICK_RETRIES,
    );
    const attemptsBefore = home.authAttempts;
    await refused.connect();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(home.authAttempts - attemptsBefore).toBe(1);
    expect(refused.view().status).toMatchObject({
      connected: false,
      error: expect.stringMatching(/refused the token/),
    });
    refused.stop();
  });

  describe("what it reads and keeps of Home Assistant, at most", () => {
    // Past a limit the connection ends; here it is not tried again while the test looks.
    const NO_RETRY = { ...QUICK_RETRIES, firstRetryMilliseconds: 60_000, longestRetryMilliseconds: 60_000 };
    // Room for the house as furnished, and `spare` entries more.
    const roomFor = (spare: number) =>
      Math.max(home.areas.length, home.devices.length, home.entities.length, home.states.size) + spare;
    const readingWith = async (limits: Partial<HomeAssistantLimits>, onState?: (state: StateEntry) => void) => {
      const reading = new HomeAssistantInventory(
        new HomeAssistantClient({ url: home.url(), token: home.token }, { ...HOME_ASSISTANT_LIMITS, ...limits }),
        NO_RETRY,
        Date.now,
        onState,
      );
      await reading.connect();
      return reading;
    };
    const stateChange = (entityId: string, state: string, attributes: object = {}) => ({
      entity_id: entityId,
      new_state: { entity_id: entityId, state, attributes },
    });

    it("ends the connection at a message longer than it reads, before reading it", async () => {
      // Only the connection under test hears the message.
      inventory.stop();
      const limit = 64 * 1024;
      const reading = await readingWith({ messageCharacters: limit });
      const parse = vi.spyOn(JSON, "parse");
      try {
        home.fire("state_changed", stateChange("sensor.huge", "on", { friendly_name: "x".repeat(limit) }));

        await eventually(() => !reading.view().status.connected);
        expect(reading.view().status.error).toBe(HOME_ASSISTANT_MESSAGES.tooBig(limit));
        expect(parse.mock.calls.some(([text]) => String(text).length > limit)).toBe(false);
      } finally {
        parse.mockRestore();
        reading.stop();
      }
    });

    it("ends the connection at a list longer than it keeps, keeping none of it", async () => {
      const limit = roomFor(0);
      const reading = await readingWith({ entries: limit });
      try {
        const before = reading.view().zigbee;
        while (home.areas.length <= limit) home.areas.push({ area_id: `room_${home.areas.length}`, name: "Room" });
        home.fire("area_registry_updated", {});

        await eventually(() => !reading.view().status.connected);
        expect(reading.view().status.error).toBe(HOME_ASSISTANT_MESSAGES.tooMany("config/area_registry/list", limit));
        expect(reading.view().zigbee).toEqual(before);
      } finally {
        reading.stop();
      }
    });

    it("keeps the states of no more entities than its limit, and ends a connection flooding it with new ones", async () => {
      const limit = roomFor(2);
      const passedOn = new Set<string>();
      const reading = await readingWith({ entries: limit }, (state) => passedOn.add(state.entity_id));
      try {
        const room = limit - reading.view().entities;
        const flood = Array.from({ length: room + 1 }, (_, index) => `sensor.flood_${index}`);
        flood.forEach((entityId) => home.fire("state_changed", stateChange(entityId, "1")));

        await eventually(() => !reading.view().status.connected);
        expect(reading.view().status.error).toBe(HOME_ASSISTANT_MESSAGES.tooManyStates(limit));
        expect(reading.view().entities).toBe(limit);
        expect(passedOn.has(flood.at(-1)!)).toBe(false);
      } finally {
        reading.stop();
      }
    });

    it("keeps no more changes than its limit while the state list loads, even of one entity, and ends that connection", async () => {
      const limit = roomFor(0);
      home.whileAnsweringStates = () => {
        home.whileAnsweringStates = null;
        for (let count = 0; count <= limit; count += 1) {
          home.fire("state_changed", stateChange("sensor.chatty", String(count)));
        }
      };
      const reading = await readingWith({ entries: limit });
      try {
        expect(reading.view().status).toMatchObject({
          connected: false,
          error: HOME_ASSISTANT_MESSAGES.tooManyStates(limit),
        });
        expect(reading.view().entities).toBe(0);
      } finally {
        reading.stop();
      }
    });

    it("ends that connection when what came while the state list loaded would keep more entities than its limit", async () => {
      const limit = roomFor(0);
      const newcomers = limit - home.states.size + 1;
      home.whileAnsweringStates = () => {
        home.whileAnsweringStates = null;
        for (let index = 0; index < newcomers; index += 1) {
          home.fire("state_changed", stateChange(`sensor.newcomer_${index}`, "1"));
        }
      };
      const reading = await readingWith({ entries: limit });
      try {
        expect(reading.view().status).toMatchObject({
          connected: false,
          error: HOME_ASSISTANT_MESSAGES.tooManyStates(limit),
        });
        expect(reading.view().entities).toBe(limit);
      } finally {
        reading.stop();
      }
    });

    it("keeps no text of a state longer than Home Assistant writes one", async () => {
      const long = "x".repeat(HOME_ASSISTANT_LIMITS.stateTextCharacters + 1);
      home.fire("state_changed", stateChange("sensor.long_state", long));
      home.setState("sensor.long_name", "on", { friendly_name: long });

      await eventually(() => inventory.facts().states.has("sensor.long_name"));
      expect(inventory.facts().states.get("sensor.long_name")!.attributes.friendly_name).toBeUndefined();
      expect(inventory.facts().states.has("sensor.long_state")).toBe(false);
    });
  });
});

describe("the Home Assistant inventory in the dashboard", () => {
  let home: FakeHomeAssistant;
  let controlPlane: TestControlPlane;
  let admin: TestClient;

  beforeEach(async () => {
    home = await FakeHomeAssistant.start();
    furnish(home);
    controlPlane = await startTestControlPlane({ homeAssistant: { url: home.url(), token: home.token } });
    await controlPlane.services.homeAssistant.connect();
    admin = (await fullySignedInAdmin(controlPlane)).client;
  });

  afterEach(async () => {
    controlPlane.services.homeAssistant.stop();
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
    await home.close();
  });

  it("serves the Home Assistant inventory, and adds it to the overview", async () => {
    const view = (await admin.get(API_ROUTES.homeAssistant)).json<HomeAssistantView>();
    expect(view.zigbee).toHaveLength(3);
    expect(view.safety).toHaveLength(1);
    expect(view.unavailableEntities).toBe(2);
    expect((await admin.get(API_ROUTES.overview)).json<OverviewView>().homeAssistant).toMatchObject({
      connected: true,
      safety: { total: 1, problems: 1 },
    });
    expect(JSON.stringify(view)).not.toContain(home.token);
  });

  it("still runs its detectors and shows its overview when Home Assistant keeps a unique id as a number", async () => {
    home.addDevice({ id: "numbered-plug", name: "Numbered Plug", identifiers: [["zha", "00:00:5e:00:53:24:00:02"]] });
    home.addEntity("numbered-plug", "zha", "switch.numbered_plug", "on", {}, { unique_id: 4711 as never });
    await controlPlane.services.homeAssistant.connect();

    await expect(controlPlane.services.detectorService.run()).resolves.toBeUndefined();
    expect((await admin.get(API_ROUTES.overview)).statusCode).toBe(200);
    expect((await admin.get(API_ROUTES.homeAssistant)).json<HomeAssistantView>().zigbee).toHaveLength(4);
  });

  it("says when it is not configured", async () => {
    const plain = await startTestControlPlane();
    const plainAdmin = (await fullySignedInAdmin(plain)).client;
    expect((await plainAdmin.get(API_ROUTES.homeAssistant)).json<HomeAssistantView>().status.configured).toBe(false);
    expect((await plainAdmin.get(API_ROUTES.overview)).json<OverviewView>().homeAssistant).toBeNull();
    await plain.app.close();
    await plain.runnerApp.close();
  });

  it("connects as soon as an admin sets it up in Settings, and lets go when it is removed", async () => {
    const plain = await startTestControlPlane();
    const plainAdmin = (await fullySignedInAdmin(plain)).client;
    const settings = apiPath(API_ROUTES.integration, { kind: "homeAssistant" });
    const status = async () => (await plainAdmin.get(API_ROUTES.homeAssistant)).json<HomeAssistantView>().status;
    expect((await plainAdmin.put(settings, { url: home.url(), token: home.token })).statusCode).toBe(204);
    let connected = false;
    for (let attempt = 0; attempt < 100 && !connected; attempt += 1) {
      connected = (await status()).connected;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(connected).toBe(true);
    expect((await plainAdmin.delete(settings)).statusCode).toBe(204);
    expect((await status()).configured).toBe(false);
    plain.services.homeAssistant.stop();
    await plain.app.close();
    await plain.runnerApp.close();
  });
});

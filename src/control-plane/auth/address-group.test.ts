import { describe, expect, it } from "vitest";
import { addressGroup } from "./address-group.js";

describe("what wrong sign-ins from an address are counted under", () => {
  it.each([
    ["192.0.2.7", "192.0.2.7"],
    ["::ffff:192.0.2.7", "192.0.2.7"],
    ["::FFFF:c000:207", "192.0.2.7"],
    ["0:0:0:0:0:ffff:192.0.2.7", "192.0.2.7"],
  ])("is an IPv4 address itself, however it comes written: %s", (address, group) => {
    expect(addressGroup(address)).toBe(group);
  });

  it.each([
    ["2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"],
    ["2001:db8:1:2::1", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002:0000:0000:0000:0001", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["1::2:3:4:5:6:7", "1:0:2:3::/64"],
    ["::1", "0:0:0:0::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["64:ff9b::192.0.2.7", "64:ff9b:0:0::/64"],
  ])("is the network of an IPv6 address, the first half of it: %s", (address, group) => {
    expect(addressGroup(address)).toBe(group);
  });

  it("is one for every address a machine on an IPv6 network can take, and another for the network beside it", () => {
    const first = addressGroup("2001:db8:1:2::1");
    expect(addressGroup("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe(first);
    expect(addressGroup("2001:db8:1:3::1")).not.toBe(first);
  });

  it("leaves what is not an address as it came", () => {
    expect(addressGroup("")).toBe("");
    expect(addressGroup("not-an-address")).toBe("not-an-address");
  });
});

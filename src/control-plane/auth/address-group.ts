import { isIP } from "node:net";
import { IPV6_GROUPS, IPV6_NETWORK_GROUPS, IPV6_NETWORK_SUFFIX } from "../../shared/constants.js";

const IPV6 = 6;
const ZONE_SEPARATOR = "%";
const HEXADECIMAL = 16;
const BITS_PER_BYTE = 8;
const BYTE_MASK = 0xff;
// How an IPv4 address is written inside an IPv6 one: five empty groups, then this one, then the address.
const IPV4_MAPPED_PREFIX = ["0", "0", "0", "0", "0", "ffff"];

/** An IPv6 address as its eight groups, each as short as it can be written. */
function groupsOf(address: string): string[] {
  // The URL parser writes every spelling of an address the one way: lower case, one "::" at most, no dotted tail.
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const [head = "", tail] = canonical.split("::");
  const before = head === "" ? [] : head.split(":");
  if (tail === undefined) return before;
  const after = tail === "" ? [] : tail.split(":");
  const empty = Array<string>(IPV6_GROUPS - before.length - after.length).fill("0");
  return [...before, ...empty, ...after];
}

const dotted = (groups: readonly string[]) =>
  groups
    .flatMap((group) => {
      const value = Number.parseInt(group, HEXADECIMAL);
      return [value >> BITS_PER_BYTE, value & BYTE_MASK];
    })
    .join(".");

/**
 * What wrong sign-ins from an address are counted under. An IPv4 address is itself, also when it comes written inside
 * an IPv6 one. An IPv6 address is its network, the first half of it: a machine there is handed every address of the
 * second half, and counting each apart would give it as many fresh starts as it asked for.
 */
export function addressGroup(address: string): string {
  const bare = address.split(ZONE_SEPARATOR)[0]!;
  if (isIP(bare) !== IPV6) return bare;
  const groups = groupsOf(bare);
  const holdsIpv4 = IPV4_MAPPED_PREFIX.every((group, at) => groups[at] === group);
  if (holdsIpv4) return dotted(groups.slice(IPV4_MAPPED_PREFIX.length));
  return `${groups.slice(0, IPV6_NETWORK_GROUPS).join(":")}${IPV6_NETWORK_SUFFIX}`;
}

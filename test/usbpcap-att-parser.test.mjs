import test from "node:test";
import assert from "node:assert/strict";

import { UsbPcapAttLineParser } from "../src/usbpcap-att-parser.mjs";
import {
  buildNotificationPcap,
  buildPcap,
  usbpcapRecord,
  aclFragment,
  attNotificationL2cap
} from "./helpers/usbpcap-synthetic.mjs";

function parseInChunks(pcap, chunkSize) {
  const parser = new UsbPcapAttLineParser();
  const lines = [];
  for (let offset = 0; offset < pcap.length; offset += chunkSize) {
    lines.push(...parser.push(pcap.subarray(offset, offset + chunkSize)));
  }
  lines.push(...parser.end());
  return lines;
}

test("synthetic notification sequence parses across arbitrary chunk boundaries", () => {
  const audio = Buffer.concat([Buffer.from([0x01, 0x08, 0xad]), Buffer.alloc(57, 0x5a)]);
  const button = Buffer.from([0, 0, 0x28, 0, 0, 0, 0, 0]);
  const pcap = buildNotificationPcap([
    { handle: 0x0025, value: Buffer.from([0x01]) },
    { handle: 0x0029, value: audio },
    { handle: 0x0017, value: button },
    { handle: 0x0025, value: Buffer.from([0x00]) }
  ]);
  const expected = [
    "0x0025|01",
    `0x0029|${audio.toString("hex")}`,
    `0x0017|${button.toString("hex")}`,
    "0x0025|00"
  ];

  for (const chunkSize of [1, 7, 1024, 64 * 1024]) {
    assert.deepEqual(parseInChunks(pcap, chunkSize), expected, `chunk size ${chunkSize}`);
  }
});

test("rejects a bad pcap magic", () => {
  const parser = new UsbPcapAttLineParser();
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0x0a0d0d0a, 0);
  header.writeUInt32LE(249, 20);
  assert.throws(() => parser.push(header), /bad pcap magic/);
});

test("rejects a non-USBPCAP linktype", () => {
  const parser = new UsbPcapAttLineParser();
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0xa1b2c3d4, 0);
  header.writeUInt16LE(2, 4);
  header.writeUInt16LE(4, 6);
  header.writeUInt32LE(0xffff, 16);
  header.writeUInt32LE(1, 20); // LINKTYPE_ETHERNET
  assert.throws(() => parser.push(header), /unsupported linktype 1/);
});

test("rejects a truncated global header on end", () => {
  const parser = new UsbPcapAttLineParser();
  parser.push(Buffer.from([0xd4, 0xc3, 0xb2, 0xa1, 0x02]));
  assert.throws(() => parser.end(), /truncated pcap global header/);
});

test("parses a synthetic single-fragment ATT notification", () => {
  const pcap = buildPcap([
    usbpcapRecord(aclFragment(attNotificationL2cap(0x002a, Buffer.from("beef", "hex")), 0x02))
  ]);
  assert.deepEqual(parseInChunks(pcap, 1024), ["0x002a|beef"]);
});

test("reassembles an L2CAP PDU split across HCI ACL fragments", () => {
  const l2cap = attNotificationL2cap(0x0029, Buffer.alloc(60, 0x5a));
  const pcap = buildPcap([
    usbpcapRecord(aclFragment(l2cap.subarray(0, 27), 0x02)),
    usbpcapRecord(aclFragment(l2cap.subarray(27, 54), 0x01)),
    usbpcapRecord(aclFragment(l2cap.subarray(54), 0x01))
  ]);
  assert.deepEqual(parseInChunks(pcap, 8), [`0x0029|${"5a".repeat(60)}`]);
});

test("skips a corrupted packet and keeps parsing the stream", () => {
  const good = usbpcapRecord(aclFragment(attNotificationL2cap(0x0025, Buffer.alloc(20, 0x00)), 0x02));
  const garbage = usbpcapRecord(Buffer.from("not a valid hci acl packet!!", "ascii"));
  const pcap = buildPcap([garbage, good, garbage]);
  assert.deepEqual(parseInChunks(pcap, 3), [`0x0025|${"00".repeat(20)}`]);
});

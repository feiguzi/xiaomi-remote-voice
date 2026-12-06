export function buildPcap(records) {
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0xa1b2c3d4, 0); // little-endian magic
  header.writeUInt16LE(2, 4);
  header.writeUInt16LE(4, 6);
  header.writeUInt32LE(0xffff, 16); // snaplen
  header.writeUInt32LE(249, 20); // LINKTYPE_USBPCAP
  return Buffer.concat([header, ...records]);
}

export function usbpcapRecord(payload, { transfer = 3, info = 1 } = {}) {
  const headerLen = 27;
  const record = Buffer.alloc(16 + headerLen + payload.length);
  record.writeUInt32LE(headerLen + payload.length, 8); // incl_len
  record.writeUInt32LE(headerLen + payload.length, 12); // orig_len
  record.writeUInt16LE(headerLen, 16);
  record[16 + 16] = info; // info: bit0 = IN
  record[16 + 21] = 0x82; // endpoint
  record[16 + 22] = transfer; // bulk
  record.writeUInt32LE(payload.length, 16 + 23); // dataLength
  payload.copy(record, 16 + headerLen);
  return record;
}

export function aclFragment(l2capChunk, pbFlag, connectionHandle = 0x0041) {
  const acl = Buffer.alloc(4 + l2capChunk.length);
  acl.writeUInt16LE(connectionHandle | (pbFlag << 12), 0);
  acl.writeUInt16LE(l2capChunk.length, 2);
  l2capChunk.copy(acl, 4);
  return acl;
}

export function attNotificationL2cap(handle, value) {
  const l2cap = Buffer.alloc(4 + 3 + value.length);
  l2cap.writeUInt16LE(3 + value.length, 0); // SDU length = opcode + handle + value
  l2cap.writeUInt16LE(0x0004, 2); // ATT CID
  l2cap[4] = 0x1b; // Handle Value Notification
  l2cap.writeUInt16LE(handle, 5);
  value.copy(l2cap, 7);
  return l2cap;
}

export function attNotificationRecord(handle, value) {
  return usbpcapRecord(aclFragment(attNotificationL2cap(handle, value), 0x02));
}

export function buildNotificationPcap(notifications) {
  return buildPcap(notifications.map(({ handle, value }) => attNotificationRecord(handle, value)));
}

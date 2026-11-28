// This phone's id, sent as device_id with every capture (SYNC): made once,
// kept in secure storage, the same whoever signs in on the phone. It tells
// the records of one phone from another's; it isn't a secret.

import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";

const KEY = "sp_device";
let id: string | null = null;

export async function loadDeviceId() {
  if (id) return id;
  id = await SecureStore.getItemAsync(KEY);
  if (!id) {
    id = Crypto.randomUUID();
    await SecureStore.setItemAsync(KEY, id);
  }
  return id;
}

// Null until loaded at start-up (session.tsx); a capture then goes without.
export const deviceId = () => id;

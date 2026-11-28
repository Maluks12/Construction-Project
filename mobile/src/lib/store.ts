// What the phone keeps for working offline (SYNC): the outbox, the records it
// pulled and the photos waiting to upload. All of it is per person, in the
// app's own documents folder, encrypted (AES-256-GCM) with a key kept in the
// phone's secure storage (Keychain / Keystore) under that person. Someone
// else signing in on this phone gets their own folder and key and never sees
// this one: the sync handover asks to keep the queue encrypted for that
// person only.

import { AESEncryptionKey, AESKeySize, AESSealedData, aesDecryptAsync, aesEncryptAsync } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";

import { fromUtf8, toUtf8 } from "./bytes";

// Who the copy belongs to: the organisation and the person (the access
// token's org and sub).
export type Owner = { org: string; user: string };

const safe = (s: string) => s.replace(/[^A-Za-z0-9-]/g, "");

export class Store {
  private dir: Directory;
  private key: AESEncryptionKey;
  // One write at a time per file; a read waits for the write before it.
  private writing = new Map<string, Promise<void>>();

  private constructor(dir: Directory, key: AESEncryptionKey) {
    this.dir = dir;
    this.key = key;
  }

  static async open(owner: Owner): Promise<Store> {
    const name = `${safe(owner.org)}_${safe(owner.user)}`;
    const dir = new Directory(Paths.document, "siteproof", name);
    dir.create({ intermediates: true, idempotent: true });
    const keyName = `sp_copy_${name}`;
    const held = await SecureStore.getItemAsync(keyName);
    let key: AESEncryptionKey;
    if (held) {
      key = await AESEncryptionKey.import(held, "base64");
    } else {
      key = await AESEncryptionKey.generate(AESKeySize.AES256);
      await SecureStore.setItemAsync(keyName, await key.encoded("base64"));
    }
    return new Store(dir, key);
  }

  async read<T>(name: string): Promise<T | undefined> {
    const bytes = await this.readBytes(name);
    if (!bytes) return undefined;
    try {
      return JSON.parse(fromUtf8(bytes)) as T;
    } catch (e) {
      console.warn(`offline store: ${name} isn't readable`, e);
      return undefined;
    }
  }

  write(name: string, value: unknown) {
    return this.writeBytes(name, toUtf8(JSON.stringify(value)));
  }

  async readBytes(name: string): Promise<Uint8Array | undefined> {
    await this.writing.get(name);
    const file = new File(this.dir, name);
    if (!file.exists) return undefined;
    try {
      const sealed = AESSealedData.fromCombined(await file.bytes());
      return await aesDecryptAsync(sealed, this.key, { output: "bytes" });
    } catch (e) {
      console.warn(`offline store: ${name} couldn't be decrypted`, e);
      return undefined;
    }
  }

  // Written whole to a temporary file, then moved into place: a phone that
  // dies mid-write keeps the previous version.
  writeBytes(name: string, bytes: Uint8Array): Promise<void> {
    const before = this.writing.get(name) ?? Promise.resolve();
    const run = before.then(async () => {
      const sealed = await aesEncryptAsync(bytes, this.key);
      const tmp = new File(this.dir, `${name}.tmp`);
      await tmp.write(await sealed.combined("bytes"));
      await tmp.move(new File(this.dir, name), { overwrite: true });
    });
    this.writing.set(
      name,
      run.catch(() => undefined),
    );
    return run;
  }

  remove(name: string) {
    const file = new File(this.dir, name);
    if (file.exists) file.delete();
  }
}

import { useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";

import { Button, Card, Muted, Notice, Pill, Row, Screen } from "@/components/ui";
import { formatTime, formatWhen } from "@/lib/format";
import { discardRecord, retryRecord, syncNow, useOfflineStatus, useOutbox } from "@/lib/offline";
import type { Queued } from "@/lib/outbox";
import { C, F } from "@/theme";

// What waits to send, and what needs the person (SYNC). Records send in the
// order they were made; photos upload after their records reach the server.
// Nothing leaves the phone until the server confirms it.
const WHY: Partial<Record<Queued["state"], string>> = {
  photo: "waits for its photo to upload",
  later: "waits for a record it belongs to",
};

const NEEDS: Partial<Record<Queued["state"], string>> = {
  conflict: "Someone changed this on the server first. Both versions are kept: check it, then send it again or remove it.",
  failed: "The server refused it as it is. Correct it on a screen and save it again, then remove this copy.",
  no_access: "You can no longer open its site. It stays here: ask an owner or SHE officer to add you back, or remove it.",
};

export default function Outbox() {
  const st = useOfflineStatus();
  const all = useOutbox();
  const [busy, setBusy] = useState(false);

  const photos = all.filter((q) => q.photo && q.photo.stage !== "done" && q.state !== "failed");
  const waiting = all.filter((q) => !q.photo && (q.state === "waiting" || q.state === "photo" || q.state === "later"));
  const needs = all.filter((q) => q.state === "conflict" || q.state === "failed" || q.state === "no_access");
  const sent = all
    .filter((q) => q.state === "sent" && !q.photo)
    .slice()
    .sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0))
    .slice(0, 15);

  async function sendNow() {
    setBusy(true);
    try {
      await syncNow();
    } finally {
      setBusy(false);
    }
  }

  function remove(q: Queued) {
    Alert.alert("Remove from the outbox?", `“${q.label}” will never reach the server.`, [
      { text: "Keep it", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => void discardRecord(q.id) },
    ]);
  }

  const sub = !st.ready
    ? "Not started"
    : st.sync.running
      ? "Sending…"
      : st.sync.online === false
        ? "No signal"
        : st.lastSyncAt
          ? `Up to date at ${formatTime(new Date(st.lastSyncAt).toISOString())}`
          : "Not synced yet";

  return (
    <Screen
      back
      title="Outbox"
      sub={sub}
      footer={<Button title="Try sending now" variant="primary" busy={busy || st.sync.running} disabled={!st.ready} onPress={() => void sendNow()} />}
    >
      {!st.sync.available && <Notice tone="warn">Your role doesn&apos;t sync. Captures need signal.</Notice>}
      {st.sync.lastError && <Notice tone="bad">The last sync stopped: {st.sync.lastError}</Notice>}

      {needs.length > 0 && (
        <Card title={`Needs you · ${needs.length}`}>
          {needs.map((q) => (
            <View key={q.id} style={s.item}>
              <View style={s.line}>
                <Text style={s.title}>{q.label}</Text>
                <Pill tone="bad">{q.state === "conflict" ? "Conflict" : q.state === "no_access" ? "No access" : "Refused"}</Pill>
              </View>
              <Muted>Made {formatWhen(q.queuedAt)}{q.error ? ` · ${q.error}` : ""}</Muted>
              <Muted>{NEEDS[q.state]}</Muted>
              <View style={s.buttons}>
                {q.state !== "no_access" && <Button title="Send again" onPress={() => void retryRecord(q.id)} style={s.grow} />}
                <Button title="Remove" variant="danger" onPress={() => remove(q)} style={s.grow} />
              </View>
            </View>
          ))}
        </Card>
      )}

      <Card title={`Waiting to send · ${waiting.length}`}>
        {waiting.length === 0 && <Row title="Nothing waiting" sub="Everything this phone captured has reached the server." />}
        {waiting.map((q) => (
          <Row
            key={q.id}
            title={q.label}
            sub={[`Made ${formatWhen(q.queuedAt)}`, WHY[q.state], q.tries > 0 && q.error ? q.error : null].filter(Boolean).join(" · ")}
            right={<Pill tone="warn">{q.state === "waiting" ? "Waiting" : "Held"}</Pill>}
          />
        ))}
      </Card>

      {photos.length > 0 && (
        <Card title={`Photos to upload · ${photos.length}`}>
          {photos.map((q) => (
            <Row
              key={q.id}
              title="Photo"
              sub={`Taken ${formatWhen(q.photo!.capturedAt)}${q.error ? ` · ${q.error}` : ""}`}
              right={<Pill tone="warn">{q.photo!.stage === "upload" ? "Uploading" : "Waiting"}</Pill>}
            />
          ))}
        </Card>
      )}

      {sent.length > 0 && (
        <Card title="Sent recently">
          {sent.map((q) => (
            <Row key={q.id} title={q.label} sub={`Sent ${formatWhen(new Date(q.sentAt ?? 0).toISOString())}`} right={<Pill tone="ok">Sent</Pill>} />
          ))}
        </Card>
      )}

      <Notice>
        Nothing is lost if the app closes or the phone has no signal. Everything stays on this phone, encrypted and locked
        to you, until the server confirms it.
      </Notice>
    </Screen>
  );
}

const s = StyleSheet.create({
  grow: { flex: 1 },
  item: { gap: 6, paddingHorizontal: 14, paddingVertical: 12, borderTopWidth: 1, borderTopColor: C.lineSoft },
  line: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  title: { fontFamily: F.semi, fontSize: 15, color: C.ink, flexShrink: 1 },
  buttons: { flexDirection: "row", gap: 8, marginTop: 4 },
});

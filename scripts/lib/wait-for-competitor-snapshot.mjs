#!/usr/bin/env node
// Waits until a competitor already has price_snapshots for today's date, i.e.
// the morning server-side parser chain has reached it. Exits 0 when the
// snapshot appears, or when the deadline passes (so local refreshes still run
// even if the morning chain is late or broken).
//
// Usage: node scripts/lib/wait-for-competitor-snapshot.mjs --adapter rozetka --until 08:00
import { createClient } from "@supabase/supabase-js";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1]);
const adapter = args.get("adapter") || "rozetka";
const [untilH, untilM] = String(args.get("until") || "08:00").split(":").map(Number);
const pollMs = Number(args.get("poll-sec") || "300") * 1000;

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, { auth: { persistSession: false } });
const today = new Date().toLocaleDateString("sv-SE");
const deadline = new Date();
deadline.setHours(untilH, untilM || 0, 0, 0);

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

async function hasSnapshot() {
  const { data: competitor } = await db.from("competitors").select("id").eq("adapter_name", adapter).maybeSingle();
  if (!competitor) return false;
  const { data } = await db
    .from("price_snapshots")
    .select("product_id")
    .eq("competitor_id", competitor.id)
    .eq("snapshot_date", today)
    .limit(1);
  return Boolean(data?.length);
}

for (;;) {
  try {
    if (await hasSnapshot()) {
      log(`${adapter}: snapshot ${today} found, morning chain done`);
      break;
    }
  } catch (e) {
    log(`${adapter}: check failed: ${String(e?.message || e)}`);
  }
  if (Date.now() >= deadline.getTime()) {
    log(`${adapter}: no snapshot ${today} by deadline, starting anyway`);
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, pollMs));
}

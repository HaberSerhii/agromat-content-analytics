// Terminal lines for a manual price pass: which step it is on and how many
// products are done. Written to stdout, so the laptop queue log gets them too.

export function progressLine(checked, total, priced, extra = "") {
  const percent = total > 0 ? Math.round((checked * 100) / total) : 100;
  return `  [${checked}/${total} · ${percent}%] з ціною: ${priced} · без ціни: ${checked - priced}${extra ? ` · ${extra}` : ""}`;
}

export function shouldReport(checked, total, every = 10) {
  return checked > 0 && (checked % every === 0 || checked === total);
}

export function step(name, index, total, text) {
  console.log(`${name}: крок ${index}/${total} — ${text}`);
}

import { html } from "hono/html";
import type { RegistryFacts } from "../services/registry-facts";

// ADR 0158: the registry's facts about a package version, for a person: the same fields an agent gets from forge_check,
// in words. Dates, counts and yes/no only; never the registry's free text. Never "safe": these are the registry's records.

const date = (iso: string | null) => (iso ? iso.slice(0, 10) : null);
const age = (days: number | null) => (days === null ? "" : days < 1 ? " (today)" : ` (${days.toLocaleString("en-US")} day${days === 1 ? "" : "s"} ago)`);
const yesNo = (b: boolean | null) => (b === null ? null : b ? "yes" : "no");

/** The facts as label and value rows; a fact the registry didn't give is left out (and counted below the list). */
export function registryFactRows(f: RegistryFacts): [string, string][] {
  const rows: [string, string | null][] = [
    ["Version", f.version ? `${f.version}${f.version_source === "registry_latest" ? " (latest release)" : ""}` : null],
    ["Package first published", date(f.package_first_published_at) && `${date(f.package_first_published_at)}${age(f.package_age_days)}`],
    ["This version published", date(f.version_published_at) && `${date(f.version_published_at)}${age(f.version_age_days)}`],
    ["Maintainers listed", f.maintainers === null ? null : String(f.maintainers)],
    ["Install scripts", f.install_scripts === null ? null : f.install_scripts.length ? f.install_scripts.join(", ") : "none"],
    ["Provenance attestation", yesNo(f.provenance_attestation)],
    ["Deprecated", yesNo(f.deprecated)],
    ["Yanked", yesNo(f.yanked)],
    ["Wheel available", yesNo(f.wheel_available)],
    ["Downloads last week", f.weekly_downloads === null ? null : f.weekly_downloads.toLocaleString("en-US")],
  ];
  return rows.filter((r): r is [string, string] => r[1] !== null);
}

/** The panel: what the registry states, labelled as not tested by The Forge. */
export function registryFactsBlock(f: RegistryFacts | undefined | null) {
  if (!f) return "";
  const reg = f.ecosystem === "npm" ? "npm" : "PyPI";
  if (f.status === "not_found") return html`<p class="small muted">The ${reg} registry has no such package or version (checked ${date(f.checked_at)}).</p>`;
  if (f.status === "not_checked" && f.not_checked_reason === "not_an_exact_version") return html`<p class="small muted">Not an exact version (a tag or range), so registry facts aren't shown.</p>`;
  if (f.status === "not_checked") return html`<p class="small muted">The ${reg} registry couldn't be read this time, so its facts aren't shown.</p>`;
  const rows = registryFactRows(f);
  const missing = f.not_checked.filter((x) => x.reason !== "not_applicable").length;
  return html`<section aria-labelledby="registry-facts"><h2 id="registry-facts">What the ${reg} registry states</h2>
<table class="table stack"><tbody>${rows.map(([k, v]) => html`<tr><th scope="row">${k}</th><td class="mono">${v}</td></tr>`)}</tbody></table>
<p class="small muted">From ${f.source}, read ${date(f.checked_at)}. Registry and advisory data, not tested by The Forge${missing ? `; ${missing} fact${missing === 1 ? "" : "s"} couldn't be read` : ""}. An install script runs code when the package installs; a provenance attestation links a version to the build that published it.</p></section>`;
}

// Parametri comuni ai test di contratto. Di default la versione fissata;
// scripts/contract-latest.sh li ripete contro un'altra immagine con
// CONTRACT_OPENCODE_VERSION=<versione> e CONTRACT_KEYLESS=1.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CAMPAIGN_ID } from "../src/cli.js";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const pinnedVersion = readFileSync(join(root, "opencode-version.txt"), "utf8").trim();
/** Versione del server sotto prova (immagine `rt-exp/opencode:<versione>`). */
export const version = (process.env["CONTRACT_OPENCODE_VERSION"] ?? pinnedVersion).trim();
/** `results/<id>/contract-<versione>.json`: di default la campagna di `npm run campaign`. */
export const resultsId = process.env["CONTRACT_RESULTS_ID"] ?? DEFAULT_CAMPAIGN_ID;
export const resultsDir = join(root, "results");
/** Solo i test senza chiave: niente `.env`, niente prompt al modello vero. */
export const keyless = process.env["CONTRACT_KEYLESS"] === "1";

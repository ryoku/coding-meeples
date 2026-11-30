// Reporter di vitest per `npm run contract`: a fine esecuzione scrive
// `results/<id>/contract-<versione>.json` (ContractResult, soglia 7) con l'esito
// di tutti i file di contract/. Un'esecuzione filtrata (solo alcuni file) non
// scrive nulla: un esito parziale non e' un contratto.
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Reporter, SerializedError, TestModule, TestRunEndReason } from "vitest/node";
import { contractResultPath, summarizeContract, type ContractCase } from "../src/contract-result.js";
import { resultsDir, resultsId, root, version } from "./contract-env.js";

const message = (e: SerializedError): string => String(e.message ?? e).split("\n")[0]!;

export default class ContractResultReporter implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>, unhandled: ReadonlyArray<SerializedError>, reason: TestRunEndReason): void {
    const expected = readdirSync(join(root, "contract")).filter((f) => f.endsWith(".test.ts"));
    const ran = new Set(modules.map((m) => basename(m.moduleId)));
    const missing = expected.filter((f) => !ran.has(f));
    if (missing.length > 0) {
      process.stderr.write(`[contract] esecuzione parziale (mancano ${missing.join(", ")}): esito non scritto\n`);
      return;
    }
    const cases: ContractCase[] = [];
    const errors: string[] = [];
    for (const m of modules) {
      const file = basename(m.moduleId);
      for (const e of m.errors()) errors.push(`${file}: ${message(e)}`);
      for (const t of m.children.allTests()) {
        const r = t.result();
        cases.push({
          name: `${file} > ${t.fullName}`,
          state: r.state,
          ...(r.state === "skipped" && r.note ? { note: r.note } : {}),
          ...(r.errors ? { errors: r.errors.map(message) } : {}),
        });
      }
    }
    for (const e of unhandled) errors.push(`non gestito: ${message(e)}`);
    if (reason === "interrupted") errors.push("esecuzione interrotta");
    const result = summarizeContract(version, cases, errors);
    const path = contractResultPath(resultsDir, resultsId, version);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(result, null, 2) + "\n");
    process.stderr.write(`[contract] ${path}: passed=${result.passed}, ${result.failures.length} voci\n`);
  }
}

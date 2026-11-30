#!/usr/bin/env bash
# T7 sull'ultima 2.x pubblicata: ricostruisce l'immagine con l'ultima versione
# stabile 2.x di @opencode/cli e ripete i test di contratto senza chiave (R37:
# nessun prompt al modello vero, nessuna spesa). Salva sempre
# results/<id>/contract-<ultima>.json (ContractResult), qualunque sia l'esito:
# un fallimento e' un rischio da riportare (soglia 7), non un errore della build,
# quindi lo script esce con 0 anche quando i test falliscono.
#
# Uso: scripts/contract-latest.sh        (da experiments/runtime-opencode)
# Variabili: CONTRACT_RESULTS_ID (default: c1, la campagna di npm run campaign).
set -uo pipefail

cd "$(dirname "$0")/.."
PINNED="$(tr -d '[:space:]' < opencode-version.txt)"
RESULTS_ID="${CONTRACT_RESULTS_ID:-c1}"
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rt-exp-contract-latest-XXXXXX")"
trap 'rm -rf "$LOG_DIR"' EXIT

# Scrive un ContractResult non superato (quando i test non arrivano a scriverlo).
write_failure() {
  local version="$1" message="$2"
  mkdir -p "results/$RESULTS_ID"
  node -e '
    const [path, version, message] = process.argv.slice(1);
    require("node:fs").writeFileSync(path, JSON.stringify({ version, passed: false, failures: [message] }, null, 2) + "\n");
  ' "results/$RESULTS_ID/contract-$version.json" "$version" "$message"
}

LATEST="$(npm view @opencode/cli versions --json 2>"$LOG_DIR/npm.err" | node -e '
  let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
    const stable = JSON.parse(s).filter((v) => /^2\.\d+\.\d+$/.test(v));
    stable.sort((a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; });
    if (stable.length) process.stdout.write(stable.at(-1));
  });
')"
if [ -z "$LATEST" ]; then
  echo "[contract-latest] impossibile leggere le versioni di @opencode/cli: $(cat "$LOG_DIR/npm.err")" >&2
  write_failure "unknown" "npm view @opencode/cli: elenco delle versioni non disponibile"
  exit 0
fi
echo "[contract-latest] versione fissata $PINNED, ultima 2.x pubblicata $LATEST"
if [ "$LATEST" = "$PINNED" ]; then
  # niente build (non si ritagga l'immagine fissata) e niente esito: contract-$PINNED.json
  # e' quello di `npm run contract`, con il test del modello vero
  echo "[contract-latest] l'ultima coincide con la fissata ($PINNED): niente da fare, vale l'esito di npm run contract"
  exit 0
fi

IMAGE="rt-exp/opencode:$LATEST"
if ! docker build -t "$IMAGE" --build-arg OPENCODE_VERSION="$LATEST" docker/ >"$LOG_DIR/build.log" 2>&1; then
  tail -20 "$LOG_DIR/build.log" >&2
  write_failure "$LATEST" "build dell'immagine $IMAGE fallita: $(tail -1 "$LOG_DIR/build.log")"
  echo "[contract-latest] RISCHIO (soglia 7): build fallita, vedi results/$RESULTS_ID/contract-$LATEST.json" >&2
  exit 0
fi

OUT="results/$RESULTS_ID/contract-$LATEST.json"
rm -f "$OUT"
# Runtime e finto provider usano la nuova immagine; il sidecar canary quella fissata.
env -u ANTHROPIC_API_KEY CONTRACT_KEYLESS=1 CONTRACT_OPENCODE_VERSION="$LATEST" CONTRACT_RESULTS_ID="$RESULTS_ID" \
  npm run contract
code=$?
if [ ! -f "$OUT" ]; then
  write_failure "$LATEST" "i test di contratto non hanno scritto l'esito (codice $code)"
fi
if [ "$code" -ne 0 ]; then
  echo "[contract-latest] RISCHIO (soglia 7): contratto non superato su $LATEST (codice $code), vedi $OUT" >&2
else
  echo "[contract-latest] contratto senza chiave superato su $LATEST: $OUT"
fi
exit 0

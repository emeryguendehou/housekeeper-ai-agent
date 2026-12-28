#!/bin/bash
# Essai du lot 2 de E03 sur une COPIE de la base : la vraie base n'est ouverte qu'en lecture seule, aucun réseau.
# Usage : bash scripts/essai_lot2.sh            (résumé)
#         VOIR=1 bash scripts/essai_lot2.sh     (imprime aussi la requête complète qui partirait vers Langfuse)
# Fait :
#   A. l'aperçu de ce qui partirait vers Langfuse, avec une clé et un projet fictifs : un message privé, puis un message
#      du groupe (jamais la mémoire de la semaine ni le nom de l'auteur) ;
#   B. l'aperçu des 60 citations du cahier (les deux sujets trop longs sont signalés) ;
#   C. le relevé des temps de réponse sur la copie (la ventilation par motif du filtre n'apparaît qu'une fois
#      mesures_tri allumée et des messages passés) ;
#   D. le délai par appel de Gemini lu depuis un fichier d'essai.
# Aucun envoi, aucun appel à Gemini ni à Langfuse. La copie vit dans un dossier privé (droits 700), le conteneur tourne
# avec le même utilisateur, et le dossier est supprimé à la fin.
set -e
cd "$(dirname "$0")/.."
membre=${MEMBRE:-Alex}
prefixe=${PREFIXE_CONTENEUR:-hk-essai-lot2}
dossier=$(mktemp -d)
chmod 700 "$dossier"
trap 'rm -rf "$dossier"' EXIT
timeout 60 python3 -c "import sqlite3,sys; s=sqlite3.connect('file:data/housekeeper.sqlite?mode=ro', uri=True); d=sqlite3.connect(sys.argv[1]); s.backup(d)" "$dossier/copie.sqlite"
cat > "$dossier/conversation.json" <<'JSON'
{"gemini_timeout_ms": 8000}
JSON
essai() {
  timeout 300 docker run --rm --pull never --network none --name "$prefixe-$(date +%s%N)" --user "$(id -u):$(id -g)" -e TZ=Europe/Paris -e HOUSEKEEPER_REGLES_DIR=/app/regles \
    -v "$PWD/app/src":/app/src:ro -v "$PWD/app/tools":/app/tools:ro -v "$PWD/config":/app/config:ro \
    -v "$PWD/schema":/app/schema:ro -v "$PWD/regles":/app/regles:ro -v "$dossier":/copie \
    housekeeper-ai-agent-ai-agent:latest timeout 120 node --no-warnings "$@"
}
filtre='"(exporte|raison|url|langfuse-project-id|Authorization)"'
echo "=== 1. A. message privé de $membre : ce qui partirait vers Langfuse (clé fictive, requête interceptée)"
if [ -n "$VOIR" ]; then
  essai /app/tools/langfuseApercu.js --db /copie/copie.sqlite --par "$membre"
else
  essai /app/tools/langfuseApercu.js --db /copie/copie.sqlite --par "$membre" | grep -E "$filtre"
fi
echo "=== 2. A. message du groupe retenu par le filtre (rien de la mémoire de la semaine ni du nom de l'auteur)"
if [ -n "$VOIR" ]; then
  essai /app/tools/langfuseApercu.js --db /copie/copie.sqlite --par "$membre" --groupe
else
  essai /app/tools/langfuseApercu.js --db /copie/copie.sqlite --par "$membre" --groupe | grep -E "$filtre"
fi
echo "=== 3. B. citations du cahier : 60 sujets, 2 trop longs, aucun deux-points"
essai /app/tools/cahierApercu.js --resume
echo "=== 4. C. temps de réponse sur la copie (sans motif tant que mesures_tri n'a rien enregistré)"
timeout 60 python3 -B scripts/hk_temps_reponse.py --db "$dossier/copie.sqlite" | tail -12
echo "=== 5. D. délai par appel de Gemini lu dans un fichier d'essai (8 000 ms), puis sans fichier (25 000 ms)"
timeout 120 docker run --rm --pull never --network none --name "$prefixe-d1-$(date +%s%N)" --user "$(id -u):$(id -g)" \
  -v "$PWD/app/src":/app/src:ro -v "$PWD/config":/app/config:ro -v "$dossier":/copie \
  housekeeper-ai-agent-ai-agent:latest timeout 60 node --no-warnings --input-type=module -e "
import { delaiParAppel } from '/app/src/agentRuntime.js';
console.log('avec fichier', delaiParAppel('/copie/conversation.json'), 'ms ; sans fichier', delaiParAppel('/copie/absent.json'), 'ms');"
echo "copie supprimée (la vraie base n'a pas bougé)"

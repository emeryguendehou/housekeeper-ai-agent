#!/bin/bash
# Essai de l'aspirateur le jour même (E02 story 2.7) sur une COPIE de la base : la vraie base n'est ouverte qu'en
# lecture seule. Usage : bash scripts/essai_aspirateur_jour_meme.sh
# Fait : copie de la base (numéros remplacés par des numéros fictifs), puis, sur deux exemplaires de la copie,
#   A. fonction « aspirateur_jour_meme » éteinte (comme aujourd'hui) ;
#   B. fonction « aspirateur_jour_meme » allumée sur la copie seulement ;
# pour chaque jour à partir d'aujourd'hui, jusqu'au premier jour où quelqu'un reçoit les trois messages de l'aspirateur
# d'entretien, puis le lendemain : préparation du jour (planificateur, deux fois), puis le transport (faux envoi, aucun réseau) toutes les
# 5 minutes de 10 h à 21 h. Affiche les messages d'aspirateur reçus par cette personne dans A et dans B (heure et texte),
# puis ce qui arrive le lendemain (dans A le message final, dans B rien). Les règles des heures viennent de
# l'instantané des règles de la copie (messages.aspirateur_relances_semaine et messages.aspirateur_relances_week_end).
# Les messages ne partent pas : l'essai écrit dans la copie, jamais dans la vraie base. Le jour de départ est celui
# d'aujourd'hui à Paris (JOUR=AAAA-MM-JJ pour en choisir un autre, JOURS=nombre de jours cherchés, 10 par défaut).
# Le passage partiel suppose la bascule des tours (le 29/12) : il est prouvé par les tests (docs/INSTALLATION.md).
# La copie vit dans un dossier privé (droits 700), supprimé à la fin.
set -e
cd "$(dirname "$0")/.."
depart=${JOUR:-$(TZ=Europe/Paris date +%F)}
jours=${JOURS:-10}
dossier=$(mktemp -d)
chmod 700 "$dossier"
trap 'rm -rf "$dossier"' EXIT
avant=$(sha256sum data/housekeeper.sqlite | cut -c1-16)
python3 - data/housekeeper.sqlite "$dossier/base.sqlite" <<'PY'
import sqlite3, sys
src = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
dst = sqlite3.connect(sys.argv[2])
src.backup(dst)
src.close()
dst.execute("UPDATE members SET whatsapp_id = '3360000000' || id || '@s.whatsapp.net' WHERE whatsapp_id IS NOT NULL")
if dst.execute("SELECT 1 FROM sqlite_master WHERE name='hk_member_identity'").fetchone():
    dst.execute("UPDATE hk_member_identity SET lid_jid = NULL")
dst.commit()
dst.close()
PY
for variante in A B; do
  cp "$dossier/base.sqlite" "$dossier/$variante.sqlite"
  chmod 666 "$dossier/$variante.sqlite"
  python3 -B engine/fonctions_admin.py --db "$dossier/$variante.sqlite" migrate --apply > /dev/null
done
python3 -B engine/fonctions_admin.py --db "$dossier/B.sqlite" set aspirateur_jour_meme on --apply | grep -E '"(fonction|apres)"'
transport() { # transport <variante> <jour>
  ticks=()
  for h in 10 11 12 13 14 15 16 17 18 19 20; do
    for m in 00 05 10 15 20 25 30 35 40 45 50 55; do ticks+=(--at "$2T$h:$m:00+01:00"); done
  done
  ticks+=(--at "${2}T21:00:00+01:00")
  timeout 300 docker run --rm --pull never --network none -e TZ=Europe/Paris \
    -v "$PWD/app/src":/app/src:ro -v "$PWD/app/test":/app/test:ro -v "$PWD/config":/app/config:ro -v "$dossier":/work \
    housekeeper-ai-agent-ai-agent:latest node --no-warnings test/e2e/regroupementDay.e2e.js --db "/work/$1.sqlite" --texte "${ticks[@]}"
}
preparer() { # preparer <variante> <jour>
  for fois in 1 2; do
    python3 -B engine/orchestrator.py --db "$dossier/$1.sqlite" run-once --on "$2" --apply > /dev/null
    python3 -B engine/notification_manager.py --db "$dossier/$1.sqlite" prepare-production --on "$2" --apply > /dev/null
    python3 -B engine/obligations_admin.py --db "$dossier/$1.sqlite" prepare-obligation-messages --on "$2" --apply > /dev/null
  done
}
resume() { # resume <fichier json> : une ligne par message d'aspirateur, "heure destinataire texte"
  python3 - "$1" <<'PY'
import json, sys
ligne = [l for l in open(sys.argv[1], encoding="utf-8").read().splitlines() if l.startswith("[")][-1]
for etape in json.loads(ligne):
    for e in etape["sends"]:
        if "spirateur d'entretien" in e["texte"]:
            print(etape["at"][11:16], e["to"], e["texte"].replace("\n", " / "), sep="\t")
PY
}
trouve=""
suivant=""
for i in $(seq 0 $((jours - 1))); do
  jour=$(date -d "$depart +$i days" +%F)
  preparer A "$jour"
  preparer B "$jour"
  transport A "$jour" > "$dossier/A.json"
  transport B "$jour" > "$dossier/B.json"
  resume "$dossier/A.json" > "$dossier/A.txt"
  resume "$dossier/B.json" > "$dossier/B.txt"
  echo "$jour : messages d'aspirateur, éteint $(wc -l < "$dossier/A.txt"), allumé $(wc -l < "$dossier/B.txt")"
  if [ -n "$trouve" ]; then
    echo "=== le lendemain, le $jour"
    echo "--- fonction éteinte (comme aujourd'hui)"; cat "$dossier/A.txt"
    echo "--- fonction allumée (rien attendu)"; cat "$dossier/B.txt"
    suivant=$jour
    break
  fi
  if [ "$(wc -l < "$dossier/B.txt")" -ge 3 ]; then
    trouve=$jour
    echo "=== le $trouve : l'aspirateur d'entretien"
    echo "--- fonction éteinte (comme aujourd'hui)"; cat "$dossier/A.txt"
    echo "--- fonction allumée"; cat "$dossier/B.txt"
  fi
done
if [ -z "$trouve" ]; then
  echo "Aucun jour à trois messages d'aspirateur sur $jours jours à partir du $depart : relance avec JOUR=AAAA-MM-JJ ou JOURS=20."
elif [ -z "$suivant" ]; then
  echo "Le lendemain du $trouve n'a pas été joué : relance avec JOURS=$((jours + 1))."
fi
apres=$(sha256sum data/housekeeper.sqlite | cut -c1-16)
if [ "$avant" = "$apres" ]; then echo "La vraie base n'a pas changé (ouverte en lecture seule)."; else echo "Le fichier de la vraie base a changé pendant l'essai : l'essai ne l'ouvre qu'en lecture seule, c'est l'agent en service qui y écrit (journal), à vérifier si le doute persiste."; fi
echo "copie supprimée"

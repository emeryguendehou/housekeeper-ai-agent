#!/bin/bash
# Essai du regroupement des messages (E02 story 2.6) sur une COPIE de la base : la vraie base n'est ouverte qu'en
# lecture seule. Usage : bash scripts/essai_regroupement.sh
# Fait : copie de la base (numéros remplacés par des numéros fictifs), puis, sur deux exemplaires de la copie,
#   A. fonction « regroupement » éteinte (comme aujourd'hui) ;
#   B. fonction « regroupement » allumée sur la copie seulement ;
# pour chaque jour à partir d'aujourd'hui, jusqu'à trouver une personne qui doit recevoir deux sujets au même moment :
# préparation du jour (planificateur, deux fois), puis le transport (faux envoi, aucun réseau) toutes les 5 minutes de
# 10 h à 21 h. Affiche les messages envoyés à cette personne dans A et dans B, avec le texte du message regroupé, puis
# le contrôle de lecture seule (aucun identifiant partagé, un seul message regroupé par moment, aucune ligne perdue).
# Les messages ne partent pas : l'essai écrit dans la copie, jamais dans la vraie base. Le jour de départ est celui
# d'aujourd'hui à Paris (JOUR=AAAA-MM-JJ pour en choisir un autre, JOURS=nombre de jours cherchés, 21 par défaut).
# La copie vit dans un dossier privé (droits 700), supprimé à la fin.
set -e
cd "$(dirname "$0")/.."
depart=${JOUR:-$(TZ=Europe/Paris date +%F)}
jours=${JOURS:-21}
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
python3 -B engine/fonctions_admin.py --db "$dossier/B.sqlite" set regroupement on --apply | grep -E '"(fonction|apres)"'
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
trouve=""
for i in $(seq 0 $((jours - 1))); do
  jour=$(date -d "$depart +$i days" +%F)
  preparer A "$jour"
  preparer B "$jour"
  transport A "$jour" > "$dossier/A.json"
  transport B "$jour" > "$dossier/B.json"
  resultat=$(python3 - "$dossier/A.json" "$dossier/B.json" <<'PY'
import json, sys
def lire(chemin):
    ligne = [l for l in open(chemin, encoding="utf-8").read().splitlines() if l.startswith("[")][-1]
    envois = []
    for etape in json.loads(ligne):
        for e in etape["sends"]:
            envois.append({"heure": etape["at"][11:16], **e})
    return envois
a, b = lire(sys.argv[1]), lire(sys.argv[2])
groupes = [e for e in b if e["lignes"] > 1]
print("oui" if groupes else "non", len(a), len(b))
PY
)
  echo "$jour : messages envoyés, éteint ${resultat#* }" | sed 's/ \([0-9]*\) \([0-9]*\)$/ \1, allumé \2/'
  if [ "${resultat%% *}" = "oui" ]; then trouve=$jour; break; fi
done
if [ -z "$trouve" ]; then
  echo "Aucun message regroupé sur $jours jours à partir du $depart : personne n'avait deux sujets au même moment. Relance avec JOUR=AAAA-MM-JJ."
else
  echo "=== le $trouve : ce que chaque personne reçoit"
  python3 - "$dossier/A.json" "$dossier/B.json" <<'PY'
import json, sys
def lire(chemin):
    ligne = [l for l in open(chemin, encoding="utf-8").read().splitlines() if l.startswith("[")][-1]
    envois = []
    for etape in json.loads(ligne):
        for e in etape["sends"]:
            envois.append({"heure": etape["at"][11:16], **e})
    return envois
a, b = lire(sys.argv[1]), lire(sys.argv[2])
groupes = [e for e in b if e["lignes"] > 1]
cible = groupes[0]["to"]
for titre, envois in (("fonction éteinte (comme aujourd'hui)", a), ("fonction allumée", b)):
    propres = [e for e in envois if e["to"] == cible]
    print(f"--- {titre} : {len(propres)} message(s) pour {cible}")
    for e in propres:
        print(f"[{e['heure']}] ({e['lignes']} sujet(s) dans ce message)")
        print("\n".join("    " + ligne for ligne in e["texte"].splitlines()))
print(f"--- au total ce jour-là : {len(a)} messages éteint, {len(b)} messages allumé")
PY
fi
echo "=== contrôle de lecture seule de la copie B"
python3 -B scripts/hk_controle_regroupement.py --db "$dossier/B.sqlite" || true
apres=$(sha256sum data/housekeeper.sqlite | cut -c1-16)
if [ "$avant" = "$apres" ]; then echo "La vraie base n'a pas changé (ouverte en lecture seule)."; else echo "Le fichier de la vraie base a changé pendant l'essai : l'essai ne l'ouvre qu'en lecture seule, c'est l'agent en service qui y écrit (journal), à vérifier si le doute persiste."; fi
echo "copie supprimée"

# Installation

Testé sous WSL Ubuntu avec Docker. Comptez une clé API Gemini et un numéro WhatsApp dédié à l'agent.

## 1. Préparer le foyer

```bash
cp .env.example .env
cp config/identities.example.json config/identities.local.json
chmod 600 .env config/identities.local.json
mkdir -m 700 data secrets
```

- Remplacez les prénoms fictifs dans `config/members.json`, puis partout où ils servent de valeur par défaut : `grep -rnE "Alex|Bruno|Chris" config engine app/src`.
- Renseignez les numéros dans `config/identities.local.json`.
- Écrivez la clé Gemini dans `secrets/gemini_api_key`, droits 600. Elle ne va ni dans Git ni dans l'image.

## 2. Construire et créer la base

```bash
docker compose build
python3 scripts/bootstrap_db.py
```

## 3. Relier WhatsApp et trouver le groupe

```bash
docker compose run --rm ai-agent node src/listGroups.js
```

Scannez le QR code, puis recopiez l'identifiant du groupe (`…@g.us`) dans `WHATSAPP_GROUP_ID` du fichier `.env`.

## 4. Figer la rotation du grand ménage

Chaque commande d'administration se lance deux fois : la première montre ce qui va changer et donne un jeton, la seconde applique avec ce jeton.

```bash
python3 engine/cleaning_admin.py freeze-plan \
  --base-sunday 2026-12-13 --previous-sunday 2026-11-29 --previous none \
  --previous-source nouveau-foyer \
  --target "bathroom=Alex,kitchen=Bruno,common=Chris,toilets=Alex,vacuum_deep=Bruno,mop=Chris"
```

Relancez la même commande en ajoutant `--apply --confirm <jeton> --operation-key installation --reason installation`.

Les dimanches de cycle sont comptés tous les 14 jours à partir de `CLEANING_ANCHOR` (`engine/cleaning_rules.py`).

## 5. Importer les numéros et allumer les fonctions

```bash
python3 engine/comms_admin.py identity-import
python3 engine/fonctions_admin.py migrate --apply
python3 engine/fonctions_admin.py status
python3 engine/fonctions_admin.py set conversation_privee on --apply
```

Tout est éteint au départ. Allumez une fonction à la fois : sans `--apply`, la commande montre seulement ce qui changerait. La liste des fonctions est dans `config/fonctions.json`. Un arrêt prend effet immédiatement, sans redémarrage.

La conversation privée demande aussi les identifiants autorisés dans `GEMINI_AGENT_PRIVATE_JIDS` (fichier `.env`).

## 6. Démarrer

```bash
docker compose up -d --build
docker compose -f compose.scheduler.yaml up -d --build
docker compose logs -f ai-agent
```

Commencez avec `HOUSEKEEPER_DELIVERY_MODE=simulate` : les messages sont journalisés sans partir. Passez à `live`, avec `SCHEDULER_APPLY=true`, quand le résultat vous convient.

## Surveillance et alertes

Un programme séparé, lancé par cron, contrôle l'agent, WhatsApp, le planificateur, les appels à Gemini et les règles. Il ne redémarre rien et n'écrit dans aucune base. Chaque canal d'alerte est facultatif et existe en version gratuite : courriel, autre numéro par CallMeBot, signal vers un relais HTTPS, fenêtre Windows.

```bash
mkdir -p -m 700 data/surveillance
python3 -B scripts/surveillance/hk_surveillance.py configurer
python3 -B scripts/surveillance/hk_surveillance.py essai-alerte
python3 -B scripts/surveillance/hk_surveillance.py verifier --a-blanc
```

Puis, avec `crontab -e`, en adaptant le chemin :

```cron
*/5 * * * * cd /chemin/vers/housekeeper-ai-agent && umask 077 && /usr/bin/flock -n data/surveillance/.verrou /usr/bin/python3 -B scripts/surveillance/hk_surveillance.py verifier
```

Sous Windows avec WSL, `scripts/surveillance/installer_tache.ps1`, lancé en administrateur, garde WSL démarré. Les seuils sont dans `config/surveillance.json`.

## Si WhatsApp est coupé

Lisez `docker compose logs --tail 100 ai-agent`. L'agent se reconnecte seul après une coupure ordinaire. Si le journal dit que la session est déconnectée, arrêtez l'agent, mettez de côté le dossier `data/whatsapp-session`, relancez et scannez le nouveau QR code.

## Nouveau moteur de tours (bascule)

Les règles de `regles/base.yaml`, complétées par `config/regles-foyer.yaml`, pilotent un moteur de tours qui remplace l'ancien calcul après une bascule. Adaptez d'abord les dates d'ancrage et les fêtes à votre foyer. Essayez toujours sur une copie de la base :

```bash
python3 -c "import sqlite3; s=sqlite3.connect('data/housekeeper.sqlite'); d=sqlite3.connect('data/copie.sqlite'); s.backup(d)"
python3 scripts/ancien_plan.py --db data/copie.sqlite --du 2027-01-04 --sortie data/ancien.json
docker compose run --rm -v "$PWD/app/tools":/app/tools:ro ai-agent \
  node tools/bascule.js apercu --db /app/data/copie.sqlite --ancien /app/data/ancien.json
docker compose run --rm -v "$PWD/app/tools":/app/tools:ro ai-agent \
  node tools/bascule.js appliquer --db /app/data/copie.sqlite --ancien /app/data/ancien.json
```

La date donnée à `--du` est le jour de la bascule. Sur la vraie base : conteneurs arrêtés, sauvegarde faite, puis la commande `appliquer` avec `--vraie-base`. La commande `retour` revient à l'ancien calcul en reprenant ce qui a été déclaré entre-temps. Les corrections se font ensuite avec `tools/toursAdmin.js`.

## Suivre les messages spontanés

`python3 scripts/hk_messages_semaine.py` compte, par semaine et par personne, les messages privés envoyés par l'agent de sa propre initiative. Lecture seule.

## Tests

La suite Python a besoin de la liste de mots : `python3 stt/build_lexicon.py /usr/share/dict/french stt/lexicon_fr.txt` (paquet `wfrench`).

```bash
python3 -m unittest discover -s tests -p 'test_*.py'
python3 -m unittest discover -s tests/surveillance -p 'test_*.py'
docker compose build ai-agent
docker run --rm --network none -e TZ=Europe/Paris -e HK_FIXTURES_DIR=/tests/fixtures \
  -e HOUSEKEEPER_REGLES_DIR=/app/regles \
  -v "$PWD/app/src":/app/src:ro -v "$PWD/app/test":/app/test:ro \
  -v "$PWD/app/tools":/app/tools:ro -v "$PWD/config":/app/config:ro \
  -v "$PWD/schema":/app/schema:ro -v "$PWD/regles":/app/regles:ro \
  -v "$PWD/tests/fixtures":/tests/fixtures:ro -w /app \
  housekeeper-ai-agent-ai-agent node --test test/*.test.js
```

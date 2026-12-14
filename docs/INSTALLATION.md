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
python3 engine/obligations_admin.py status
python3 engine/obligations_admin.py switch --name obligations.prepare --on
```

Tout est éteint au départ. Allumez une fonction à la fois.

## 6. Démarrer

```bash
docker compose up -d --build
docker compose -f compose.scheduler.yaml up -d --build
docker compose logs -f ai-agent
```

Commencez avec `HOUSEKEEPER_DELIVERY_MODE=simulate` : les messages sont journalisés sans partir. Passez à `live`, avec `SCHEDULER_APPLY=true`, quand le résultat vous convient.

## Tests

La suite Python a besoin de la liste de mots : `python3 stt/build_lexicon.py /usr/share/dict/french stt/lexicon_fr.txt` (paquet `wfrench`).

```bash
python3 -m unittest discover -s tests -p 'test_*.py'
docker compose build ai-agent
docker run --rm --network none -e TZ=Europe/Paris -e HK_FIXTURES_DIR=/tests/fixtures \
  -v "$PWD/app/src":/app/src:ro -v "$PWD/app/test":/app/test:ro \
  -v "$PWD/app/tools":/app/tools:ro -v "$PWD/config":/app/config:ro \
  -v "$PWD/tests/fixtures":/tests/fixtures:ro -w /app \
  housekeeper-ai-agent-ai-agent node --test test/*.test.js
```

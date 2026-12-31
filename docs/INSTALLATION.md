# Installation

Testé sous WSL Ubuntu avec Docker. Comptez une clé API Gemini et un numéro WhatsApp dédié à l'agent.

## Installation guidée

Une commande pose les questions et prépare le foyer, de deux à six personnes. Les étapes détaillées qui suivent restent valables pour tout régler à la main.

**Avant de commencer.** La connexion à WhatsApp passe par Baileys, une bibliothèque non officielle. WhatsApp peut
bloquer le numéro utilisé. Prenez un numéro dédié à l'agent : avec un numéro personnel, un blocage couperait le
WhatsApp de son titulaire.

### La commande

```bash
python3 scripts/installer_foyer.py
```

La commande pose les questions suivantes, puis demande confirmation avant d'écrire quoi que ce soit.

| Question | À savoir |
|---|---|
| Nombre de personnes, prénoms, numéros | numéros avec l'indicatif du pays (33... pour la France) |
| Qui administre l'agent | une des personnes citées |
| Le numéro de l'agent est-il dédié | sinon le risque de blocage est à confirmer |
| Premier dimanche de grand ménage | un grand ménage va du dimanche au samedi, tous les 14 jours |
| Jours fixes pour les poubelles et le lave-vaisselle | noté seulement, pas encore pris en compte |
| Données d'une personne qui part | effacées ou gardées |

Elle écrit ensuite les fichiers du foyer (`config/`, `.env`), crée la base `data/housekeeper.sqlite`, construit
l'image de l'agent et fait partir la base sur le moteur de tours. Aucun fichier de code n'est modifié. Les fichiers
remplacés sont gardés dans `data/avant-installation/`.

- Elle refuse de rien faire si une base existe déjà.
- Si une étape échoue, les fichiers sont remis en place et la base incomplète est mise de côté dans
  `data/installation-echouee/`. On peut relancer.
- `--a-blanc` pose les questions et n'écrit rien.
- `--reponses fichier.json` rejoue une installation sans questions.
- `--sans-docker` s'arrête avant le départ sur le moteur de tours et affiche la commande à lancer.

À deux ou trois, chacun a une grosse et une petite tâche à chaque grand ménage. À quatre, deux personnes en ont deux
et deux en ont une, à tour de rôle. À cinq ou six, la plupart en ont une seule. À sept, les six tâches ne suffisent
plus, l'installation refuse.

### La clé et WhatsApp

Écrivez la clé Gemini dans `secrets/gemini_api_key`, puis `chmod 600 secrets/gemini_api_key`. Elle ne va ni dans
Git, ni dans `.env`, ni dans l'image.

```bash
docker compose run --rm ai-agent node src/listGroups.js
```

Scannez le QR code avec le téléphone du numéro de l'agent, puis recopiez l'identifiant du groupe du foyer (`…@g.us`)
dans `WHATSAPP_GROUP_ID` du fichier `.env`. Cette commande ne se lance qu'agent arrêté et n'envoie aucun message.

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

## Fonctions récentes (éteintes par défaut)

Chaque fonction se règle par `python3 engine/fonctions_admin.py set <nom> on --apply` et se coupe avec `off`, sans redémarrage. Sans ligne en base, une fonction est éteinte. Sans `--apply`, la commande montre seulement ce qui changerait.

| Fonction | Ce qu'elle fait | Prérequis |
|---|---|---|
| `absences` | Un membre déclare en privé une absence (dates de début et de fin) ; il sort des tours pour ces dates, qui passent au présent suivant. L'absence se modifie ou s'annule. | Bascule des tours faite |
| `absences_grand_menage` | Le grand ménage est réparti entre les présents. Un membre absent toute la semaine du cycle n'a pas de tour ; les tâches sans titulaire ne sont ni comptées ni ratées. L'administrateur est averti si la répartition est impossible. | Bascule, `absences` |
| `remplacants` | Quand un membre dit qu'il ne peut pas faire un tour du quotidien, les autres présents reçoivent la question en privé. La question passe au groupe si personne n'a dit oui au bout d'une heure. Une dette est créée pour celui qui a demandé. | Bascule |
| `remplacants_grand_menage` | La même recherche pour un tour du grand ménage, ou un volontaire pour une tâche sans titulaire. | Bascule, `remplacants` |
| `vacances` | Un jour où personne n'est présent, ou où une seule personne reste (selon la règle `absences.seul_present`), n'a aucun tour. Aucun message ne part à une personne absente. | Bascule, `absences` |
| `regroupement` | Ce qui est dû à la même personne au même moment part en un seul message. La règle `messages.volets` choisit ce qui est envoyé pour les volets. | Aucun |
| `aspirateur_jour_meme` | Les messages de l'aspirateur d'entretien partent le jour du tour seulement, trois au plus, aux heures des règles du foyer. | Bascule pour le passage partiel |
| `silence_fetes` | Les jours de fête listés dans `config/regles-foyer.yaml`, aucun message spontané. Les réponses aux messages reçus restent possibles et l'échéance du grand ménage ne change pas. | Aucun |
| `rappels_avancement` | Les rappels du grand ménage partent le mercredi, le vendredi et le jour de l'échéance. Un membre qui a déclaré lui-même une de ses tâches la veille ou le jour même n'est pas rappelé ce jour-là, avec un plafond de quatre rappels par cycle. | Aucun |
| `desambiguation` | Quand « j'ai fini » peut viser deux tâches, l'agent pose la question « laquelle ? » au lieu d'enregistrer. | Aucun |
| `prochains_rappels` | Un membre demande en privé ses prochains rappels et reçoit les dates et heures prévues. | Aucun |
| `vocaux_groupe` | Un vocal du groupe est transcrit sur place même sans mention de l'agent, puis le filtre du groupe décide comme pour un écrit. Rien n'est gardé si le filtre ne le retient pas. Le périmètre de `config/voice.json` reste prioritaire. | Aucun |

Quelques changements n'ont pas d'interrupteur propre : une seule relance de retard par personne et par cycle (elle suit la fonction des initiatives), un bilan du dimanche envoyé seulement s'il y a quelque chose à dire, une annonce des tâches faites sans la liste de ce qui reste, et le dernier modèle Gemini qui a répondu essayé en premier. Ils sont couverts par les suites de tests.

Les règles associées sont dans `regles/base.yaml` et `config/regles-foyer.yaml` (durée maximale d'une absence, tâches remplaçables, délai de réponse, jours de fête, heures des relances).

Ces fonctions sont éprouvées par les suites de tests et par des déroulés multi-cycles sur une copie de la base. Elles n'ont pas encore été essayées en conditions réelles. Les scripts `scripts/essai_*.sh` rejouent chaque cas sur une copie, sans rien envoyer, la vraie base n'étant ouverte qu'en lecture seule. Ils supposent une base déjà en service : l'agent doit avoir démarré au moins une fois, ce qui enregistre les règles du foyer, et des tours doivent être en cours. Par exemple :

```bash
bash scripts/essai_absences.sh
bash scripts/essai_regroupement.sh
bash scripts/essai_vacances.sh
```

Ils utilisent l'image construite par `docker compose build ai-agent`. Trois relevés en lecture seule aident à suivre ces fonctions une fois allumées : le contrôle du regroupement des messages, les temps de réponse par semaine, et la part des règles en service que l'administrateur peut vérifier lui-même :

```bash
python3 scripts/hk_controle_regroupement.py
python3 scripts/hk_temps_reponse.py
python3 scripts/hk_releve_okr8.py
```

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

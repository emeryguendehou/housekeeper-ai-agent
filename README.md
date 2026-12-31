# Housekeeper AI Agent

**Un agent WhatsApp qui organise et suit les tâches ménagères d'un logement partagé, pour que plus personne n'ait à le faire.**

*In short (English): a WhatsApp agent that schedules, reminds and tracks household chores for a shared flat. Gemini understands the messages, deterministic code decides who may do what. Runs in hardened Docker containers, with local speech-to-text. In service since December 2026.*

## Réalisé gratuitement

Tout a été réalisé gratuitement : des outils libres, l'offre gratuite de Gemini et un ordinateur à la maison. Chacun peut le reproduire.

## Le problème

Le sujet paraît banal : qui sort les poubelles, qui a fait la salle de bain, c'est à qui ce samedi. En pratique, quelqu'un finit par tenir le compte, relancer les autres et arbitrer. Housekeeper prend ce rôle.

Ce que ça change :

- personne n'a à retenir les tours ni à relancer les autres ;
- les rappels viennent d'un outil neutre, et les retards restent en privé ;
- la répartition est comptée, donc vérifiable par chacun ;
- un échange ou un remplacement se règle en un message, avec l'accord de l'autre ;
- l'esprit libéré sert à autre chose : études, travail, autres projets.

## Ce qu'il sait faire

| Domaine | Fonctions |
|---|---|
| Grand ménage (tous les 14 jours) | Répartition tournante, annonce, rappels, suivi pour s'assurer que le travail est fait, témoin, annulation, échange, remplacement, contestation, checklist détaillée |
| Tours du quotidien | Volets, poubelles, lave-vaisselle, aspirateur, textiles : qui est le prochain, qui a du retard |
| Règles des tours | Décrites dans un fichier lisible, validées par un schéma, avec date d’effet et explication ; dettes de remplacement, fêtes, signalement quand ce n’était pas à soi |
| Conversation | En privé et dans le groupe, par texte, message vocal, réaction ou bouton ; question « laquelle ? » quand une déclaration peut viser deux tâches, « mes prochains rappels » à la demande, vocaux du groupe transcrits sur place sans qu'il faille mentionner l'agent |
| Absences et remplacements | Une absence déclarée retire la personne des tours pour ses dates ; recherche d'un remplaçant pour un tour du quotidien ou du grand ménage ; grand ménage réparti entre les présents ; vacances et jours sans tour quand il ne reste personne ou une seule personne |
| Messages sobres | Un seul message par personne et par moment ; aspirateur d'entretien limité à trois rappels le jour même ; silence des jours de fête ; rappels du grand ménage qui suivent l'avancement |
| Mémoire | Historique sur 12 mois, règles du foyer votées par les membres |
| Messages spontanés | Annonce des tâches faites, initiatives, bilan du dimanche et du mois |
| Exploitation | Bilan de santé demandé en privé, journal d'audit, effacement des données sur demande, un interrupteur par fonction, relevé des messages spontanés par semaine |
| Fiabilité | Messages reçus et réponses suivis en base, pour reprendre après une coupure ; surveillance à part, avec alertes |

## Fonctions récentes, éteintes par défaut

Les absences et remplacements, le grand ménage entre présents, les vacances, le message unique par moment, les rappels du jour même, le silence des fêtes, la question « laquelle ? », « mes prochains rappels » et les vocaux du groupe ont chacun leur interrupteur dans `config/fonctions.json`. Tous sont éteints à l'installation, et l'agent se comporte alors comme avant.

Ces fonctions sont vérifiées par les suites de tests et par des déroulés sur une copie de la base, sans envoi. Elles n'ont pas encore été essayées en conditions réelles : allumez-les une à une, d'abord sur une copie. Plusieurs supposent que la bascule vers le nouveau moteur de tours soit faite. La marche à suivre est dans [docs/INSTALLATION.md](docs/INSTALLATION.md).

Se sont ajoutés, avec chacun leur interrupteur éteint : l'accord de chaque personne par trois boutons, l'effacement complet de ses données, la protection des consignes de l'agent, les règles consultables et adoptables en parlant à l'agent, la question de vérification après une tâche, les habitudes d'absence apprises, les arrivées et départs confirmés par la personne qui administre, et des modules ajoutables à part ([docs/BRIQUES.md](docs/BRIQUES.md)). Une installation guidée et une sauvegarde automatique complètent le tout ([docs/INSTALLATION.md](docs/INSTALLATION.md), [docs/EXPLOITATION.md](docs/EXPLOITATION.md)). La personnalité de l'agent se règle dans `regles/personnalite.md`.

## Réflexion proactive, à blanc

L'étape suivante : que l'agent décide lui-même quand écrire. Pour l'observer sans risque, une boucle tourne à blanc. Deux fois par jour, et après un événement comme une déclaration, l'agent lit l'état du foyer, demande à Gemini ce qu'il ferait (écrire, reporter ou se taire), passe la réponse aux garde-fous du code et la note dans un journal. **Rien n'est envoyé.** `app/tools/agentPilotage.js` choisit pour qui elle réfléchit et `scripts/hk_agent_a_blanc.py` met côte à côte ce qui est parti et ce que l'agent aurait fait. Elle tient dans l'offre gratuite de Gemini, avec un plafond d'appels par jour.

D'autres fonctions l'accompagnent :

| Interrupteur | Effet |
|---|---|
| `contexte_complet` | L'état du foyer, le fil de la conversation et le message cité sont joints à chaque échange |
| `comptes_justes` | Question quand un prénom est approximatif, plusieurs auteurs dans un même message, cycle en cours par défaut |
| `demandes` | Pause des messages jusqu'à une date, rappel demandé, message au groupe demandé par un membre |
| `rafales` | Plusieurs messages rapprochés reçoivent une seule réponse, sans perdre de déclaration |
| `agent_proactif` | La réflexion à blanc décrite ci-dessus |

Toutes sont éteintes à l'installation, y compris après la migration des interrupteurs. Chacune s'allume seule avec, par exemple :

```bash
python3 engine/fonctions_admin.py set rafales on --apply
```

## Mesures facultatives

Le code sait envoyer à Langfuse ce qui part déjà vers l'IA, sans numéro ni identifiant, et mesurer le tri du groupe. Tout est éteint : sans clé, sans configuration et sans interrupteur, rien ne part. La configuration n'est pas encore fournie à l'installation. `scripts/essai_lot2.sh` montre sur une copie ce qui serait envoyé, sans réseau.

## Schéma de l'agent

```mermaid
flowchart LR
    U["Membres du foyer<br/>WhatsApp"] <--> A

    subgraph PC["Ordinateur à la maison · Docker"]
        A["Agent · Node 22<br/>identité, filtre, outils, envois"]
        S["Planificateur · Python<br/>aucun réseau"]
        V["Voix vers texte · whisper.cpp<br/>réseau interne seul"]
        L["Classificateur Laya<br/>observation seule, optionnel"]
        D[("SQLite<br/>tâches, envois, audit")]
        C["config/ et regles/<br/>lecture seule"]
        W["Surveillance · cron<br/>hors des conteneurs, lecture seule"]
    end

    G["API Gemini"]

    A <--> G
    A --> V
    A --> L
    A <--> D
    S <--> D
    C --> A
    C --> S
    W -.-> A
    W -.-> S
    W -.-> D
    W -->|alertes| X["Courriel, autre numéro,<br/>fenêtre du PC"]
```

## Le trajet d'un message

```mermaid
sequenceDiagram
    participant M as Membre
    participant A as Agent
    participant G as Gemini
    participant B as Base

    M->>A: J'ai sorti les poubelles
    A->>A: Qui écrit ? (numéro vérifié, par le code)
    A->>A: Ce message doit-il être traité ? (filtre du groupe)
    A->>G: Texte, contexte récent, outils autorisés
    G->>A: Demande l'enregistrement du tour fait
    A->>A: Droits et arguments vérifiés par le code
    A->>B: Écriture
    A->>M: ✅ sur le message
```

**Le principe de conception :** le modèle comprend le langage, le code décide. Gemini ne choisit jamais l'identité de l'auteur, ni ses droits, ni le calendrier.

## Volet IA

- Appel d'outils : des fonctions ciblées, une par action métier, sans accès libre à la base.
- Règles déterministes avant le modèle dans le groupe, pour ne pas lui envoyer les conversations qui ne concernent pas le ménage.
- Plusieurs modèles Gemini, avec repli automatique, et un nombre limité de tours d'outils par message.
- Transcription locale des vocaux ; en cas de doute, l'agent demande confirmation au lieu d'agir.
- Un classificateur entraîné sur place, avec environ 85 % de réussite à ce stade, tourne en observation. Son entraînement continue pour approcher 99 % et remplacer à terme les règles déterministes.

Détails : [docs/IA.md](docs/IA.md).

## Sécurité

| Couche | Mesures |
|---|---|
| Identité et droits | Authentification par le code, données privées cloisonnées, accord requis pour modifier la charge d'un autre |
| Conteneurs | Utilisateur non root, disque en lecture seule, aucune capacité Linux, mémoire et processus limités |
| Réseau | Planificateur sans réseau, transcription sans Internet, aucun port publié |
| Secrets | Clé API dans un secret Docker, hors du dépôt et de l'image, date de renouvellement suivie |
| Envois | Limite de rythme, file d'envoi, jamais de renvoi automatique d'un message au sort incertain, arrêt d'urgence |
| Traçabilité | Journal d'audit en ajout seul, traces sans texte ni numéro |
| Surveillance | Programme séparé qui ne redémarre rien, n'écrit dans aucune base et alerte sans texte de message ni numéro |
| Données | Conservation limitée à 12 mois ; chaque membre peut faire effacer ses échanges privés |
| Changements | Aperçu, jeton de confirmation, journal et retour arrière ; nouveautés éteintes par défaut |
| Chaîne de livraison | Tests, recherche de secrets, analyse de code et des dépendances à chaque changement |

Modèle de menaces rapporté aux listes OWASP 2026 (LLM et agents) : [docs/SECURITE.md](docs/SECURITE.md).

## Démarrer

Il vous faut Docker, un numéro WhatsApp pour l'agent et une clé API Gemini. Le guide pas à pas est dans [docs/INSTALLATION.md](docs/INSTALLATION.md).

> **À savoir avant d'installer.** La connexion à WhatsApp passe par [Baileys](https://github.com/WhiskeySockets/Baileys), une bibliothèque non officielle. WhatsApp peut bloquer le numéro utilisé : prenez un numéro dédié.

## L'adapter à votre usage

Le même squelette convient à d'autres suivis partagés : astreintes d'une équipe, permanences d'une association, entretien de locaux.

| Vous voulez changer | Où regarder |
|---|---|
| Les prénoms | `config/members.json`, puis les valeurs par défaut du code (voir le guide) |
| Les tâches et leur détail | `config/cleaning_handbook.json`, `engine/init_db.py` |
| Les tours, les heures d'envoi | `config/obligations.json`, `engine/cleaning_rules.py` |
| Les règles du nouveau moteur de tours | `regles/base.yaml`, `config/regles-foyer.yaml` |
| Les fonctions allumées | `config/fonctions.json`, `engine/fonctions_admin.py` |
| Les alertes | `config/surveillance.json` |
| Les règles d'accord | `config/agreements.json`, `config/decisions.json` |
| Les textes du bot | `engine/*_texts.py`, `app/src/` |

## À savoir avant de l'adapter

- La rotation du grand ménage est prévue pour trois membres.
- Les textes et la compréhension sont en français.
- Des prénoms et la date de départ du cycle sont à changer dans le code (voir le guide).
- Les messages traités passent par l'API Gemini de Google : lisez les conditions de l'offre gratuite. Les vocaux, eux, sont transcrits sur place.
- La checklist fournie est celle d’un appartement réel : adaptez-la au vôtre.

## Évolutions possibles

Nombre de membres libre, autres langues, classificateur local à la place des règles déterministes, sauvegarde hors de la machine.

## Qualité

Deux suites de tests, Python (moteur et règles) et JavaScript (agent), exécutables sans réseau et rejouées à chaque changement par GitHub Actions.

## Auteur et licence

Conçu, développé et exploité par **Emery Guendehou**.

Distribué sous la licence [MIT + NO CLAUDE (MITNC-1.0)](LICENSE). Les prénoms de ce dépôt (Alex, Bruno, Chris) sont fictifs.

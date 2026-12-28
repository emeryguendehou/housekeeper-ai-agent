# Sécurité

## Ce qu'on protège

| Actif | Menace principale |
|---|---|
| Session WhatsApp | Prise de contrôle du numéro de l'agent |
| Clé API | Usage frauduleux, coûts |
| Conversations privées | Lecture par un autre membre ou par un tiers |
| Tâches et tours | Modification par quelqu'un qui n'en a pas le droit |
| Envois | Messages en rafale, en double ou au mauvais destinataire |

## Frontières de confiance

```mermaid
flowchart TB
    subgraph NF["Non fiable"]
        M["Messages, vocaux, réactions"]
        R["Réponses du modèle"]
    end
    subgraph CTRL["Contrôles écrits en code"]
        I["Identité de l'auteur"]
        F["Filtre du groupe"]
        O["Droits et arguments de chaque outil"]
        E["File d'envoi et limite de rythme"]
    end
    subgraph F2["Fiable"]
        DB[("Base et journal d'audit")]
        CF["Règles en lecture seule"]
    end
    M --> I --> F --> R --> O --> DB
    CF --> F
    CF --> O
    DB --> E
```

## OWASP Top 10 for Agentic Applications (2026)

| Risque | Réponse dans ce projet | Évolution possible |
|---|---|---|
| ASI01 Détournement d'objectif | Filtre avant le modèle, identité et droits hors du modèle, contenus présentés comme des données | Classificateur local en amont |
| ASI02 Détournement d'outils | Outils ciblés, arguments validés, nombre de tours limité, accords pour toucher à la charge d'autrui | |
| ASI03 Abus d'identité et de privilèges | Auteur déterminé par le code à partir du numéro vérifié ; données privées cloisonnées | Protéger son compte WhatsApp par la validation en deux étapes |
| ASI04 Chaîne d'approvisionnement | Verrou des dépendances, empreintes vérifiées pour whisper.cpp et ses modèles, actions CI épinglées | Épingler les images de base, publier un SBOM |
| ASI05 Exécution de code | Aucun outil d'exécution, disque en lecture seule | |
| ASI06 Empoisonnement de la mémoire | Historique borné et purgé, règles permanentes soumises à un vote | |
| ASI07 Communication entre agents | Sans objet : un seul agent | |
| ASI08 Défaillances en cascade | Délais, limite d'envoi, pas de renvoi d'un message incertain, mise en pause de la transcription après des erreurs répétées, surveillance séparée avec alertes | Surveillance depuis une autre machine |
| ASI09 Excès de confiance de l'utilisateur | Confirmation sur les vocaux douteux, annonces visibles, annulation possible | |
| ASI10 Agent incontrôlé | Arrêt d'urgence des envois, un interrupteur par fonction, éteint par défaut et à effet immédiat, journal d'audit | |

## OWASP Top 10 for LLM Applications (2026), points principaux

| Risque | Réponse |
|---|---|
| LLM01 Injection de prompt | Voir ASI01 |
| LLM02 Divulgation d'informations | Cloisonnement par membre, journaux sans texte ni numéro. Les messages traités sont transmis à Google |
| LLM03 Autonomie excessive | Le modèle n'a que des outils métier ; calendrier et droits sont fixés par le code |
| LLM06 Consommation sans limite | Limites de messages par heure dans le groupe, limite de rythme, délai et tours maximaux |

## Durcissement des conteneurs

Utilisateur non root, `read_only`, `cap_drop: ALL`, `no-new-privileges`, limites de mémoire et de processus, `/tmp` sans exécution, journaux Docker tournants, `config/` monté en lecture seule, aucun port publié. Le planificateur a `network_mode: none` ; la transcription n'a qu'un réseau interne.

L'agent refuse de démarrer si la session ou la base ne sont pas accessibles à son utilisateur, plutôt que d'en créer de nouvelles.

## Messages en transit et alertes

La table des messages reçus ne garde aucun contenu. Le contenu d'une réponse à envoyer est effacé dès son état final. Les alertes de surveillance ne contiennent ni texte de message, ni numéro, ni identifiant ; les secrets des canaux sont dans `secrets/`, en droits 600, jamais montés dans un conteneur.

## Fonctions récentes

Les nouvelles fonctions (absences, remplacements, vacances, message unique, vocaux du groupe) sont éteintes par défaut. Éteintes, elles n'ajoutent ni outil, ni message, ni écriture. Les outils d'absence ne sont offerts qu'en privé ; dans le groupe, seule la réponse à une demande de remplaçant est permise, et seulement à un destinataire de la demande. Une demande d'effacement des données efface aussi les dates d'absence de la personne. Les retards ne sont jamais envoyés dans le groupe.

## Cycle de développement (DevSecOps)

| Étape | Pratique |
|---|---|
| Concevoir | Plan écrit et règles métier validées avant le code |
| Coder | Changements éteints par défaut, derrière des interrupteurs |
| Tester | Tests Python et JavaScript sans réseau |
| Analyser | Secrets (gitleaks), code (CodeQL), dépendances et fichiers (Trivy) dans GitHub Actions |
| Livrer | Sauvegarde, aperçu, jeton de confirmation, retour arrière |
| Exploiter | Bilan de santé, journal d'audit, purge, renouvellement de la clé |

## Données personnelles

Obtenez l'accord des personnes qui parleront à l'agent et dites-leur que leurs messages passent par un service d'IA tiers. Chacun peut demander l'effacement de ses échanges privés.

## Références

- [OWASP Top 10 for Agentic Applications](https://genai.owasp.org/top-10-for-agentic-applications-2026/)
- [OWASP Top 10 for LLM Applications](https://genai.owasp.org/top-10-for-llm-applications-2026/)
- [Secure use of GitHub Actions](https://docs.github.com/en/actions/reference/security/secure-use)
- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)

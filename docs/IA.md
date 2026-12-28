# Le volet IA

## Répartition des rôles

| Le modèle (Gemini) | Le code |
|---|---|
| Comprend la phrase | Identifie l'auteur |
| Choisit un outil et ses arguments | Vérifie les droits et les arguments, puis exécute |
| Formule la réponse | Décide des tours, des échéances et des messages programmés |

Un agent n'est utile ici que pour le langage. Le calendrier, l'équité et les droits restent dans du code testable, qui donne toujours le même résultat.

## Outils exposés au modèle

Chaque outil correspond à une action métier : consulter les tâches ou les tours, signaler qu'une tâche est faite, annuler, proposer un échange, répondre à une demande, enregistrer une décision du foyer, chercher dans l'historique, régler ses rappels, déclarer une absence, demander un remplaçant, connaître ses prochains rappels. Les outils des fonctions éteintes ne sont pas présentés au modèle. Ce sont des fonctions ciblées : il n'existe ni outil d'exécution de code, ni requête SQL libre, ni appel web.

## Contexte et mémoire

- Historique récent de la conversation, borné en nombre de messages.
- Recherche dans l'historique à la demande, avec une période qui s'élargit.
- Les décisions du foyer sont des données structurées. Une règle permanente demande l'accord des autres membres : un membre ne peut pas l'imposer par une simple phrase adressée au modèle.
- Les messages et les résultats d'outils sont présentés au modèle comme des données, pas comme des instructions.

## Robustesse

- Nombre de tours d'outils limité par message, délai maximal par appel.
- Liste de modèles avec repli sur le suivant en cas d'indisponibilité.
- Un interrupteur par fonction, éteint par défaut. Éteinte, une fonction ne change pas le prompt.
- Messages reçus et réponses suivis en base : après une coupure, le travail reprend sans double envoi d’un message au sort incertain.
- Des tests comparent le prompt et les textes à des références, pour voir toute dérive.

## Voix

`whisper.cpp` tourne dans un conteneur sans accès à Internet ; l'audio ne touche pas le disque. Un filtre rejette les transcriptions vides, répétées ou inventées. Sous un seuil de confiance, l'agent cite ce qu'il a entendu et demande confirmation. Dans le groupe, un vocal qui ne s'adresse pas à l'agent n'est transcrit que si la fonction `vocaux_groupe` est allumée ; si elle est allumée, un vocal non retenu ou non compris ne provoque aucune réponse, et rien n'est gardé quand le filtre ne retient pas le message.

## Classificateur Laya (optionnel)

Un classificateur a été entraîné pour reconnaître sur place les messages liés au ménage. Il atteint environ 85 % de réussite à ce stade et tourne en observation, à côté des règles déterministes. L'entraînement continue pour approcher 99 % : il pourra alors remplacer ces règles, sans envoyer de message à un service extérieur pour ce tri.

Ce dépôt contient le service (`classifier/`, `compose.laya.yaml`). Les poids entraînés et les données d'entraînement ne sont pas publiés ; sans eux, laissez `OBSERVATION_ENABLED=false`.

# Briques connectées

Une brique est un petit programme ou appareil (un capteur, un volet motorisé, un afficheur) qui parle avec
l'agent par des fichiers, sans port réseau ni mot de passe. Aucune brique n'est autorisée tant que
l'administratrice n'en a pas ajouté une.

## Ce qu'une brique peut faire

Chaque brique a trois listes fermées dans `config/briques.json`.

| Liste | Sens | Valeurs possibles |
|---|---|---|
| `lire` | ce qu'elle peut demander à voir | `taches_du_jour`, `grand_menage`, `jour_de_silence` |
| `mesures` | ce qu'elle peut annoncer | les noms que l'administratrice choisit |
| `ordres` | ce que l'application peut lui demander | les noms que l'administratrice choisit |

| Lecture | Réponse |
|---|---|
| `taches_du_jour` | codes et états des tâches du quotidien du jour |
| `grand_menage` | dates du grand ménage en cours ou à venir, nombre de tâches et de tâches faites |
| `jour_de_silence` | vrai ou faux |

Aucune brique ne peut écrire à quelqu'un, déclarer une tâche faite, changer un tour, ni voir un prénom ou un
numéro. Les mesures sont gardées dans la base (`br_mesures`) ; aucune n'agit sur les tâches. Les ordres
n'ont encore aucun déclencheur automatique, et le modèle n'a aucun outil pour en donner.

## Ajouter une brique

1. Écrire la brique dans `config/briques.json`, depuis le PC.

```json
{
  "_format": "briques_v1",
  "briques": [
    { "nom": "volet-salon", "lire": ["jour_de_silence"], "mesures": ["volet_ouvert"], "ordres": ["ouvrir"] }
  ]
}
```

2. Allumer la fonction, une fois : `python3 engine/fonctions_admin.py set briques on` montre le changement,
   ajouter `--apply` pour l'écrire.

Le nom d'une brique tient en minuscules, chiffres, `-` et `_` (32 au plus) ; un nom de mesure ou d'ordre
commence par une lettre, sans `-`. Une seule entrée invalide rend toute la liste inutilisable : aucune brique
n'est alors autorisée, et l'état de l'agent le dit.

Le fichier est relu à chaque passe (une par minute) : retirer une brique agit à la passe suivante.

## Format des échanges

La porte crée `data/briques/<nom>/entree` et `data/briques/<nom>/sortie`.

Demande déposée par la brique dans `entree`, un objet JSON par fichier, nom en `.json` (lettres, chiffres, `-`,
`_`). Écrire d'abord sous un nom en `.tmp`, puis renommer.

```json
{ "genre": "lire", "nom": "jour_de_silence" }
{ "genre": "mesure", "nom": "volet_ouvert", "valeur": false, "le": "2027-01-12T10:00:00+01:00" }
```

La réponse arrive dans `sortie` sous le même nom (ou sous le nom donné par `"reponse"`), par exemple
`{"ok":true,"jour":"2027-01-12","silence":false}` ou `{"ok":false,"motif":"droit_absent"}`. La demande est
ensuite retirée de `entree`. Un ordre arrive dans `sortie` sous le nom `ordre-<clé>.json`. La brique retire de
`sortie` ce qu'elle a lu : au-delà de 100 fichiers, la porte refuse d'en ajouter.

`valeur` est un nombre, vrai, faux, ou un texte court sans espaces. Une demande fait 8 Ko au plus ; 20 demandes
par brique sont traitées à chaque passe.

## Refus

Chaque refus est écrit dans la table `br_journal`, avec l'un de ces motifs.

| Motif | Cause |
|---|---|
| `droit_absent` | la demande ne figure pas dans les listes de la brique |
| `brique_inconnue` | dossier sans entrée dans la liste, ou brique retirée (ses fichiers ne sont ni lus ni effacés) |
| `lien_symbolique` | lien à la place d'un fichier ou d'un dossier, jamais suivi |
| `chemin_exterieur` | un nom de la demande sort de la boîte (`/`, `..`) |
| `trop_gros` | plus de 8 Ko |
| `illisible` | pas un objet JSON attendu, nom de fichier non admis |
| `sortie_pleine` | la brique ne vide pas sa boîte de sortie |

Voir les derniers refus :

```
sqlite3 -readonly data/housekeeper.sqlite "SELECT le, brique, genre, nom, motif FROM br_journal WHERE resultat='refusé' ORDER BY id DESC LIMIT 20"
```

Le journal et les mesures ne sont pas encore purgés automatiquement.

## Isoler une brique

La porte limite ce qu'une brique obtient par sa boîte. Elle ne retient pas un programme lancé sur le PC avec un
accès au disque : celui-ci pourrait lire la base ou modifier la liste. Une brique dont on n'est pas l'auteur se
lance dans son propre conteneur, avec pour seul dossier monté le sien (`data/briques/<nom>`), et sans le reste
de `data/`, sans `config/`, sans `secrets/`.

## Essayer sans rien toucher

`node tools/briqueEssai.js --db <copie de la base>` joue une brique d'essai dans un dossier temporaire et dit,
contrôle par contrôle, ce qui a été accepté et refusé. La vraie base est refusée.
